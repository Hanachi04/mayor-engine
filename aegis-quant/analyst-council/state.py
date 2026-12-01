from typing import TypedDict, Any


class CouncilState(TypedDict, total=False):
    symbol: str
    as_of: int
    snapshot: dict[str, Any]
    fundamentals: dict[str, Any]
    sentiment: dict[str, Any]
    technicals: dict[str, str]
    council_decision: str
    risk_pct: float
    reflection_context: str
    data_status: str
    missing_fields: list[str]
