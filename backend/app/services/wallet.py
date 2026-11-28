"""Koku wallet — server-authoritative economy (monetization plan, branch 1).

Earning and spending both happen here so the client can never set a balance:
- `award_correct_check` credits koku for a correct /check answer (authenticated callers only).
- `spend` debits coins / consumes items atomically (guarded UPDATE — no read-modify-write race).

Catalog items:
- "omamori"     buy a streak-freeze charm: coins -= PRICE_OMAMORI * qty, freezes += qty
- "use_freeze"  consume an owned charm (streak logic, branch 3): freezes -= qty, no coin cost
- "extra_pack"  +EXTRA_PACK_SIZE exercises for TODAY (free tier): coins -= PRICE_EXTRA_PACK * qty,
                today's used-counter -= size (may go negative = extra headroom; resets next day)
- "streak_repair"  buy back a broken daily streak; price scales with the LOST streak length, =
                min(REPAIR_BASE + REPAIR_PER_DAY * lost, REPAIR_MAX). The lost length is read from
                the server's OWN copy of the progress snapshot (brokenStreak.streak), NOT the
                client-sent qty — so a patched client can't understate qty to pay less. Falls back
                to qty only when no snapshot is on record yet (legacy clients), so a legitimate
                repair is never blocked. (Residual: the snapshot is still client-authored; full
                authority would need a server-side streak counter — see BACKLOG.)
"""

from __future__ import annotations
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.config import settings
from ..db.models import AwardedToken, LearningIssuedItem, LearningSession, Progress, User
from .gating import _normalize_day, _utc_day

_UNKNOWN_ITEM = "Unknown shop item."
_NOT_ENOUGH = "Not enough koku."
_NO_FREEZES = "No omamori left."


def combo_bonus_for(run: int) -> int:
    """Combo koku for reaching `run` consecutive correct answers. Non-zero only when run is a
    multiple of COMBO_EVERY; diminishing by tier (BASE − (tier−1)·STEP), floored at MIN. Pure."""
    if run <= 0 or settings.COMBO_EVERY <= 0 or run % settings.COMBO_EVERY != 0:
        return 0
    tier = run // settings.COMBO_EVERY
    return max(settings.COMBO_BONUS_BASE - (tier - 1) * settings.COMBO_BONUS_STEP, settings.COMBO_BONUS_MIN)


async def reset_correct_run(user: User | None, db: AsyncSession, *, commit: bool = True) -> None:
    """Reset the consecutive-correct run, optionally inside a caller's locked transaction."""
    if user is None or user.correct_run == 0:
        return
    await db.execute(update(User).where(User.id == user.id).values(correct_run=0))
    user.correct_run = 0
    if commit:
        await db.commit()


async def award_correct_check(
    user: User | None, db: AsyncSession, jti: str | None = None, *, durable_item_id: UUID | None = None
) -> tuple[int, int | None, int, int]:
    """Credit koku for one correct interactive answer.

    `jti` (a hash of the sealed exercise token) makes the award one-time-use: replaying the SAME
    token credits nothing (idempotent), so a patched client can't farm koku by resubmitting a known
    correct answer. The FIRST correct answer of each UTC day adds a one-time first-win bonus, and
    every COMBO_EVERY consecutive correct answers adds a diminishing combo bonus (the run is tracked
    server-side). Returns (earned_total, new_balance, first_win_bonus, combo_bonus); (0, None, 0, 0)
    for anonymous callers — `earned_total` already includes both bonuses."""
    if user is None:
        return 0, None, 0, 0
    # Row-lock the account for the read-modify-write below (correct_run advance + once-per-day
    # first-win check). Without it two concurrent correct answers could both see last_win_day != today
    # and double-credit the first-win bonus, or both read the same correct_run and lose a combo step.
    # Mirrors the lock in gating.consume_daily_exercise / rewards.grant_scroll. Released by the commit.
    await db.refresh(user, with_for_update=True)
    if durable_item_id is not None:
        item = (await db.execute(select(LearningIssuedItem).join(LearningSession).where(
            LearningIssuedItem.id == durable_item_id, LearningSession.user_id == user.id)
            .with_for_update().execution_options(populate_existing=True))).scalar_one_or_none()
        if item is None:
            raise HTTPException(400, detail="The source practice item is unavailable.")
        if item.token_hash != jti:
            raise HTTPException(400, detail="The reward identity does not match the issued item.")
        if item.rewarded:
            return 0, user.coins, 0, 0
        # Persisted in the very same transaction as the credit. Outlives AwardedToken pruning.
        item.rewarded = True
    if jti:
        # Insert the token's id; a PK conflict means it was already rewarded → credit nothing.
        res = await db.execute(
            pg_insert(AwardedToken)
            .values(jti=jti, user_id=user.id)
            .on_conflict_do_nothing(index_elements=["jti"])
        )
        if res.rowcount == 0:
            balance = (await db.execute(select(User.coins).where(User.id == user.id))).scalar_one()
            if durable_item_id is not None:
                await db.commit()
            return 0, balance, 0, 0  # replay — idempotent no-op
    # Black Belt perk: double koku per correct answer.
    base = settings.COIN_REWARD_CORRECT * (2 if user.is_premium else 1)
    # First-win-of-day bonus: once per UTC day, on the first genuine correct answer.
    today = _utc_day()
    first_win = settings.FIRST_WIN_BONUS if user.last_win_day != today else 0
    # Combo bonus: advance the server-tracked run, reward each COMBO_EVERY milestone.
    new_run = user.correct_run + 1
    combo = combo_bonus_for(new_run)
    values: dict = {"coins": User.coins + base + first_win + combo, "correct_run": new_run}
    if first_win:
        values["last_win_day"] = today
    res = await db.execute(
        update(User).where(User.id == user.id).values(**values).returning(User.coins)
    )
    balance = res.scalar_one()
    if first_win:
        user.last_win_day = today
    user.correct_run = new_run
    await db.commit()
    return base + first_win + combo, balance, first_win, combo


async def spend(user: User, db: AsyncSession, item: str, qty: int) -> User:
    """Apply one catalog purchase/consumption atomically; refresh and return the user.

    409 when the balance (coins or freezes) is insufficient; 400 for an unknown item."""
    if item in ("omamori", "omamori_promo"):
        price = settings.PRICE_OMAMORI_PROMO if item == "omamori_promo" else settings.PRICE_OMAMORI
        cost = price * qty
        stmt = (
            update(User)
            .where(User.id == user.id, User.coins >= cost)
            .values(coins=User.coins - cost, freezes=User.freezes + qty)
        )
        short = _NOT_ENOUGH
    elif item in ("extra_pack", "extra_pack_promo"):
        if not settings.EXERCISE_QUOTAS_ENABLED:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Exercises are already unlimited.")
        # Two-step on purpose: the coin debit is the guarded (race-safe) part; the quota bump is a
        # plain ORM update on the already-loaded row, committed together with the debit below.
        cost = settings.PRICE_EXTRA_PACK * qty
        stmt = (
            update(User)
            .where(User.id == user.id, User.coins >= cost)
            .values(coins=User.coins - cost)
        )
        short = _NOT_ENOUGH
        res = await db.execute(stmt)
        if res.rowcount == 0:
            await db.rollback()
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=short)
        _normalize_day(user)
        # Promo: double pack for the same price (FOMO limit offer).
        size = settings.EXTRA_PACK_SIZE * (2 if item == "extra_pack_promo" else 1)
        user.starter_used -= size * qty
        await db.commit()
        await db.refresh(user)
        return user
    elif item == "streak_repair":
        # Price off the server's OWN record of the lost streak (the last-synced snapshot's
        # brokenStreak.streak), not the client-sent qty — the client flushes its snapshot just
        # before repairing, so the value is current. Fall back to qty only when no snapshot exists
        # yet, so a legitimate repair is never blocked. See the module docstring for the residual.
        snap = await db.get(Progress, user.id)
        broken = (snap.data.get("brokenStreak") if snap and snap.data else None) or {}
        try:
            lost = int(broken.get("streak") or 0)
        except (TypeError, ValueError):
            lost = 0
        if lost <= 0:
            lost = qty
        cost = min(settings.REPAIR_BASE + settings.REPAIR_PER_DAY * lost, settings.REPAIR_MAX)
        stmt = (
            update(User)
            .where(User.id == user.id, User.coins >= cost)
            .values(coins=User.coins - cost)
        )
        short = _NOT_ENOUGH
    elif item == "use_freeze":
        stmt = (
            update(User)
            .where(User.id == user.id, User.freezes >= qty)
            .values(freezes=User.freezes - qty)
        )
        short = _NO_FREEZES
    else:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=_UNKNOWN_ITEM)

    res = await db.execute(stmt)
    if res.rowcount == 0:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=short)
    await db.commit()
    await db.refresh(user)
    return user
