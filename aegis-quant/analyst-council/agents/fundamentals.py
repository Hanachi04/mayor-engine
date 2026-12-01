"""
Fundamentals agent. No external API call — reads volume/market_cap from the
local snapshot only. Never fabricates a value for missing fields.

View: {
  status: "complete" | "partial" | "unavailable",
  volume_bn: float | None,        # in billions, None when unavailable
  market_cap_bn: float | None,    # in billions, None when unavailable
  missing_fields: list[str],
  reason: str,
}

If both fields are present and numeric, returns them normalized to billions
with status "complete". If one is present, returns it with status "partial".
If neither is present (or NaN/None), returns status "unavailable" with both
None and the missing fields listed. Missing data is an explicit, organized
state — never an invented number — so callers can distinguish data
insufficiency from a real signal.
"""
import math


def _as_float(value):
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(number):
        return None
    return number


def fundamentals_node(state: dict) -> dict:
    """Build fundamentals view from snapshot without raising on missing data."""
    snapshot = state.get("snapshot", {}) if isinstance(state, dict) else {}

    volume = _as_float(snapshot.get("volume"))
    market_cap = _as_float(snapshot.get("market_cap"))

    missing_fields = []
    if volume is None:
        missing_fields.append("volume")
    if market_cap is None:
        missing_fields.append("market_cap")

    volume_bn = volume / 1e9 if volume is not None else None
    market_cap_bn = market_cap / 1e9 if market_cap is not None else None

    if not missing_fields:
        status = "complete"
        reason = "volume and market_cap present"
    elif volume is not None or market_cap is not None:
        status = "partial"
        reason = f"missing fundamentals fields: {', '.join(missing_fields)}"
    else:
        status = "unavailable"
        reason = f"missing fundamentals fields: {', '.join(missing_fields)}"

    return {
        "fundamentals": {
            "status": status,
            "volume_bn": volume_bn,
            "market_cap_bn": market_cap_bn,
            "missing_fields": missing_fields,
            "reason": reason,
        }
    }
