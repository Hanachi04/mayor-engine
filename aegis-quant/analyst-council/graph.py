from langgraph.graph import END, START, StateGraph

from state import CouncilState
from agents.fundamentals import fundamentals_node
from agents.sentiment import sentiment_node
from agents.technicals import technicals_node


def build_graph() -> StateGraph:
    """
    Build the Analyst Council layer graph.

    Flow:
      START → fundamentals, technicals, sentiment (parallel)
              ↓ (all complete)
              → council_decision (aggregates views)
              → END

    Each agent builds its own independent view from the snapshot.
    The council node aggregates them and renders a final recommendation.
    """
    graph = StateGraph(CouncilState)

    graph.add_node("fundamentals", fundamentals_node)
    graph.add_node("technicals", technicals_node)
    graph.add_node("sentiment", sentiment_node)
    graph.add_node("council_decision", council_decision_node)

    graph.add_edge(START, "fundamentals")
    graph.add_edge(START, "technicals")
    graph.add_edge(START, "sentiment")

    graph.add_edge("fundamentals", "council_decision")
    graph.add_edge("technicals", "council_decision")
    graph.add_edge("sentiment", "council_decision")

    graph.add_edge("council_decision", END)

    return graph.compile()


def council_decision_node(state: dict) -> dict:
    """
    Aggregate fundamentals, technicals, and sentiment into a council decision.

    Logic:
      1. Technicals: weight 40% (most responsive to real-time price action).
      2. Sentiment: weight 35% (AI-powered momentum detector, external validation).
      3. Fundamentals: weight 25% (long-term health check, lowest frequency change).

    Decision: count bullish/bearish votes (using weights) and return majority.
    Risk: fixed at 2% per position (placeholder, can be overridden later).

    Data-status handling: when fundamentals are partial/unavailable the
    decision is still rendered from technicals+sentiment, but the output
    carries an explicit data_status/missing_fields/notes so callers never
    mistake a data-shortfall state for a real risk-reducing signal.
    """
    technicals = state.get("technicals", {})
    sentiment = state.get("sentiment", {})
    fundamentals = state.get("fundamentals", {})
    snapshot = state.get("snapshot", {}) if isinstance(state, dict) else {}

    # Extract signals (default to neutral if missing).
    tech_signals = [
        technicals.get("rsi_signal", "neutral"),
        technicals.get("macd_signal", "neutral"),
        technicals.get("bollinger_signal", "neutral"),
    ]
    sent_signal = sentiment.get("label", "neutral")
    fund_signals = []  # Fundamentals don't produce directional signals yet; only info.

    # Weighted vote.
    bullish_score = 0.0
    bearish_score = 0.0

    # Technicals: 40% (3 signals, 40/3 ≈ 13.3% each).
    for sig in tech_signals:
        if sig == "bullish":
            bullish_score += 0.4 / 3
        elif sig == "bearish":
            bearish_score += 0.4 / 3

    # Sentiment: 35%.
    if sent_signal == "bullish":
        bullish_score += 0.35
    elif sent_signal == "bearish":
        bearish_score += 0.35

    # Fundamentals: 25% (no signals yet, placeholder).
    # (could add fundamentals-based signals here in future iterations).

    # Render decision. Missing fundamentals contribute no vote; they do not
    # push the decision toward BUY/SELL.
    if bullish_score > bearish_score:
        decision = "BUY"
    elif bearish_score > bullish_score:
        decision = "SELL"
    else:
        decision = "HOLD"

    # Propagate an organized data-status so the caller can tell a complete
    # view apart from a partial/unavailable one.
    raw_status = None
    if isinstance(fundamentals, dict):
        raw_status = fundamentals.get("status")
    if raw_status is None and isinstance(snapshot, dict):
        raw_status = snapshot.get("data_status")

    if raw_status in ("complete", "partial", "unavailable", "empty"):
        data_status = raw_status
    else:
        data_status = "unknown"

    if isinstance(fundamentals, dict) and fundamentals.get("missing_fields") is not None:
        missing_fields = list(fundamentals.get("missing_fields") or [])
    elif isinstance(snapshot, dict) and snapshot.get("missing_fields") is not None:
        missing_fields = list(snapshot.get("missing_fields") or [])
    else:
        missing_fields = []

    if data_status == "complete":
        data_note = "fundamentals complete"
    elif data_status == "partial":
        data_note = f"fundamentals partial (missing: {', '.join(missing_fields)})"
    elif data_status in ("unavailable", "empty"):
        data_note = f"fundamentals unavailable (missing: {', '.join(missing_fields)})"
    else:
        data_note = "fundamentals status unknown"

    reflection = f"Technicals: {tech_signals}, Sentiment: {sent_signal}, {data_note}"

    return {
        "council_decision": decision,
        "risk_pct": 2.0,
        "reflection_context": reflection,
        "data_status": data_status,
        "missing_fields": missing_fields,
    }
