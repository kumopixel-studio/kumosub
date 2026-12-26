"""Tests for SubtitleStore ordering, dialogue context, ContinuousStreamSegmenter, and SRT."""

from kumosub.models import ContinuousStreamSegmenter, SubtitleStore, format_srt_timestamp


def test_format_srt_timestamp():
    assert format_srt_timestamp(0.0) == "00:00:00,000"
    assert format_srt_timestamp(65.432) == "00:01:05,432"
    assert format_srt_timestamp(3723.999) == "01:02:03,999"


def test_out_of_order_completion_preserves_sequence():
    store = SubtitleStore()
    store.upsert_delta("item_1", "おはよう", 10.0)
    store.upsert_delta("item_2", "元気ですか", 12.0)

    # Complete item_2 first, then item_1 out of order.
    store.set_source_final("item_2", "お元気ですか？", 13.5)
    store.set_source_final("item_1", "おはようございます。", 11.5)

    store.set_translation("item_2", "你还好吗？", final=True)
    store.set_translation("item_1", "早上好。", final=True)

    entries = store.entries()
    assert [e.item_id for e in entries] == ["item_1", "item_2"]
    assert entries[0].source_text == "おはようございます。"
    assert entries[0].translated_text == "早上好。"
    assert entries[1].source_text == "お元気ですか？"
    assert entries[1].translated_text == "你还好吗？"

    # Late draft must NOT overwrite finalized translation.
    store.set_translation("item_1", "早", final=False)
    assert store.get("item_1").translated_text == "早上好。"


def test_recent_context_limit_and_dialogue_context():
    store = SubtitleStore()
    for i in range(1, 13):
        iid = f"item_{i}"
        store.set_source_final(iid, f"台詞{i}", float(i * 2))
        store.set_translation(iid, f"台词{i}", final=(i < 12))

    ctx = store.recent_context(limit=6)
    assert len(ctx) == 6
    assert ctx[0] == ("台詞6", "台詞6".replace("詞", "词"))
    assert ctx[-1] == ("台詞11", "台词11")

    dctx = store.recent_dialogue_context(limit=10, exclude_item_id="item_12")
    assert len(dctx) == 10
    assert dctx[0] == ("台詞2", "台词2")
    assert dctx[-1] == ("台詞11", "台词11")

    # Non-finalized source line without translation is still included when not excluded.
    store.upsert_delta("item_13", "新しい台詞", 30.0)
    dctx2 = store.recent_dialogue_context(limit=3)
    assert dctx2[-1] == ("新しい台詞", "")


def test_continuous_stream_segmenter_roll_and_srt():
    store = SubtitleStore()
    seg = ContinuousStreamSegmenter(store, pause_roll_seconds=1.8, zh_sentence_max_chars=36)

    # Word-by-word append on sentence 1.
    prev, curr = seg.on_input_delta("大丈夫", 1.0)
    assert prev is None and curr.source_text == "大丈夫"
    prev, curr = seg.on_output_delta("你没事", 1.2)
    assert curr.translated_text == "你没事"
    prev, curr = seg.on_output_delta("吧？", 1.4)
    assert curr.translated_text == "你没事吧？"

    # Next delta after sentence-ending punctuation rolls sentence 1 into history.
    prev, curr = seg.on_output_delta("嗯", 1.8)
    assert prev is not None and prev.translated_text == "你没事吧？"
    assert curr is not None and curr.translated_text == "嗯"

    # Pause > 1.8s rolls even without punctuation.
    prev, curr = seg.on_output_delta("走吧", 4.5)
    assert prev.translated_text == "嗯"
    assert curr.translated_text == "走吧"

    # Very long line (>= 48 chars) splits cleanly at clause punctuation.
    long_chunk = "这件事我本来是不打算告诉任何人的，但是今天既然你特意跑过来问起这件事我还是决定把全部的真相"
    seg.on_output_delta(long_chunk, 4.7)
    prev, curr = seg.on_output_delta("都说出来，", 4.9)
    assert prev.translated_text.endswith("都说出来，")
    assert curr is not None and curr.translated_text == ""

    srt = store.to_srt(bilingual=False)
    assert "你没事吧？" in srt
    assert "走吧" in srt


def test_srt_export_bilingual_and_zh_only():
    store = SubtitleStore()
    store.set_source_final("a", "倍返しだ！", 100.0, started_at=100.0)
    store.set_translation("a", "加倍奉还！", final=True)
    store.set_source_final("b", "行こう。", 104.0, started_at=102.5)
    store.set_translation("b", "走吧。", final=True)

    srt_bi = store.to_srt(bilingual=True)
    assert "1\n00:00:00,000 --> 00:00:00,500\n倍返しだ！\n加倍奉还！" in srt_bi
    assert "2\n00:00:02,500 --> 00:00:04,000\n行こう。\n走吧。" in srt_bi

    srt_zh = store.to_srt(bilingual=False)
    assert "倍返しだ！" not in srt_zh
    assert "加倍奉还！" in srt_zh
    assert "走吧。" in srt_zh
