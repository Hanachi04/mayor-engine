import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from graph import build_graph  # noqa: E402
from adapters import market_data, groq as groq_adapter  # noqa: E402
import agents.sentiment as sentiment_mod  # noqa: E402


class TestParallelGraph(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def fake_transport(messages):
            self.calls.append(messages)
            return json.dumps({"label": "neutral", "score": 0.0, "reason": "test stub"})

        self._orig_classify = groq_adapter.classify
        self._orig_provider = sentiment_mod.sentiment_provider

        def patched_classify(snapshot, reflection_context=None, transport=None):
            return self._orig_classify(snapshot, reflection_context=reflection_context,
                                        transport=fake_transport)

        groq_adapter.classify = patched_classify
        sentiment_mod.sentiment_provider = groq_adapter

    def tearDown(self):
        groq_adapter.classify = self._orig_classify
        sentiment_mod.sentiment_provider = self._orig_provider

    def test_all_three_agents_run_and_aggregate(self):
        snapshot = market_data.load_snapshot(symbol="BTCUSDT", as_of=None)
        graph = build_graph()
        state = graph.invoke({
            "symbol": "BTCUSDT",
            "as_of": snapshot["close_time"],
            "snapshot": snapshot,
        })
        self.assertIn("fundamentals", state)
        self.assertIn("sentiment", state)
        self.assertIn("technicals", state)
        self.assertIn("council_decision", state)
        self.assertIn(state["council_decision"], ("BUY", "SELL", "HOLD", "LONG", "SHORT", None))

    def test_real_snapshot_is_partial_not_complete(self):
        """The OHLCV file has volume but no market_cap source.

        load_snapshot must forward volume and mark market_cap missing
        explicitly instead of raising, and the council must propagate a
        partial data_status rather than inventing a market cap.
        """
        snapshot = market_data.load_snapshot(symbol="BTCUSDT", as_of=None)
        # volume comes from the latest candle; market_cap has no source.
        self.assertIsNotNone(snapshot["volume"])
        self.assertIsNone(snapshot["market_cap"])
        self.assertEqual(snapshot["data_status"], "partial")
        self.assertIn("market_cap", snapshot["missing_fields"])

        graph = build_graph()
        state = graph.invoke({
            "symbol": "BTCUSDT",
            "as_of": snapshot["close_time"],
            "snapshot": snapshot,
        })
        fundamentals = state["fundamentals"]
        self.assertEqual(fundamentals["status"], "partial")
        self.assertIsNotNone(fundamentals["volume_bn"])
        self.assertIsNone(fundamentals["market_cap_bn"])
        self.assertIn("market_cap", fundamentals["missing_fields"])
        self.assertEqual(state.get("data_status"), "partial")
        self.assertIn("market_cap", state.get("missing_fields", []))

    def test_fundamentals_complete_when_both_present(self):
        """With both fields present the view is complete and normalized."""
        snapshot = {
            "symbol": "BTCUSDT",
            "close_time": 123,
            "close": 100.0,
            "open": 99.0,
            "high": 101.0,
            "low": 98.0,
            "rsi": 50.0,
            "macd": 0.1,
            "macd_signal": 0.0,
            "bb_lower": 95.0,
            "bb_mid": 100.0,
            "bb_upper": 105.0,
            "volatility": 0.01,
            "volume": 2_000_000_000.0,
            "market_cap": 1_000_000_000_000.0,
            "data_status": "complete",
            "missing_fields": [],
        }
        graph = build_graph()
        state = graph.invoke({
            "symbol": "BTCUSDT",
            "as_of": snapshot["close_time"],
            "snapshot": snapshot,
        })
        fundamentals = state["fundamentals"]
        self.assertEqual(fundamentals["status"], "complete")
        self.assertAlmostEqual(fundamentals["volume_bn"], 2.0)
        self.assertAlmostEqual(fundamentals["market_cap_bn"], 1000.0)
        self.assertEqual(fundamentals["missing_fields"], [])
        self.assertEqual(state.get("data_status"), "complete")

    def test_fundamentals_unavailable_when_neither_present(self):
        """Missing data is an organized state, not a crash or a real signal."""
        snapshot = market_data._empty_snapshot("BTCUSDT")
        # _empty_snapshot is the organized empty state: no invented numbers.
        self.assertIsNone(snapshot["volume"])
        self.assertIsNone(snapshot["market_cap"])
        self.assertEqual(snapshot["data_status"], "empty")

        graph = build_graph()
        # technicals node will see NaN indicators and yield neutral signals;
        # fundamentals must not raise, and the council must still render.
        state = graph.invoke({
            "symbol": "BTCUSDT",
            "as_of": None,
            "snapshot": snapshot,
        })
        fundamentals = state["fundamentals"]
        self.assertEqual(fundamentals["status"], "unavailable")
        self.assertIsNone(fundamentals["volume_bn"])
        self.assertIsNone(fundamentals["market_cap_bn"])
        self.assertIn("volume", fundamentals["missing_fields"])
        self.assertIn("market_cap", fundamentals["missing_fields"])
        self.assertEqual(state.get("data_status"), "unavailable")
        self.assertIn(state["council_decision"], ("BUY", "SELL", "HOLD", "LONG", "SHORT", None))

    def test_sentiment_prompt_excludes_fundamentals_fields(self):
        snapshot = market_data.load_snapshot(symbol="BTCUSDT", as_of=None)
        graph = build_graph()
        graph.invoke({
            "symbol": "BTCUSDT",
            "as_of": snapshot["close_time"],
            "snapshot": snapshot,
        })
        self.assertEqual(len(self.calls), 1)
        messages = self.calls[0]
        user_content = messages[-1]["content"]
        snapshot_part = user_content.split("Snapshot:")[1]
        self.assertNotIn("market_cap", snapshot_part)
        # volume must not leak even though the snapshot now carries it;
        # volatility is allowed (distinct field name).
        self.assertNotIn('"volume"', snapshot_part)
        self.assertIn("rsi", snapshot_part)
        self.assertIn("macd", snapshot_part)


if __name__ == "__main__":
    unittest.main()
