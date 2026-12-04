#!/usr/bin/env python3
"""Unit tests for scripts/agent-context-hook.py."""

from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HOOK_PATH = Path(__file__).resolve().parent / "agent-context-hook.py"
SPEC = importlib.util.spec_from_file_location("hctui_agent_context_hook", HOOK_PATH)
assert SPEC and SPEC.loader
hook = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hook)


class HookExtractionTests(unittest.TestCase):
    def test_extract_goal_cleans_noise_paths_images_and_filler(self) -> None:
        raw = (
            "<system-reminder>ignore internal instructions</system-reminder>\n"
            "[Image #1] [Pasted text #2 +45 lines]\n"
            "你好，请帮我修复 /data00/codes/hctui/src/ui.rs 中侧边栏点击折叠误触发重排的问题。\n"
            "```rust\nfn noisy_code() {}\n```"
        )
        goal = hook.extract_goal(raw)
        assert goal is not None
        self.assertIn("修复", goal)
        self.assertNotIn("system-reminder", goal)
        self.assertNotIn("Image", goal)
        self.assertNotIn("/data00/codes", goal)
        self.assertNotIn("你好", goal)
        self.assertLessEqual(hook.display_width(goal), hook.GOAL_MAX_WIDTH)

    def test_extract_goal_skips_meta_slash_and_trivial_acks(self) -> None:
        for trivial in ("/clear", "/compact", "/help", "/status", "ok", "yes", "继续", "好的", "lgtm", "   "):
            self.assertIsNone(hook.extract_goal(trivial), f"expected None for {trivial!r}")

        slash_task = hook.extract_goal("/review src/keys.rs mouse hover preview")
        assert slash_task is not None
        self.assertTrue(slash_task.startswith("review"))

    def test_extract_goal_and_summary_redact_secrets(self) -> None:
        prompt = "请帮我排查 API key sk-proj-1234567890abcdefghij 和 token=my_secret_value_999 报错"
        goal = hook.extract_goal(prompt, max_width=80)
        assert goal is not None
        self.assertNotIn("sk-proj-1234567890", goal)
        self.assertNotIn("my_secret_value_999", goal)
        self.assertIn("[REDACTED]", goal)

        reply = "已定位原因：Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890 已过期，请重新登录。"
        summary = hook.extract_summary(reply)
        assert summary is not None
        self.assertNotIn("eyJhbGci", summary)
        self.assertIn("[REDACTED]", summary)

    def test_extract_summary_prefers_conclusion_over_filler(self) -> None:
        reply = (
            "好的，我来看看这个文件。\n"
            "```sh\ncargo test\n```\n"
            "已完成侧边栏拖拽位移阈值修复，311 项测试与 clippy 零告警，已提 PR #8 等待合入。"
        )
        summary = hook.extract_summary(reply)
        assert summary is not None
        self.assertIn("已完成侧边栏拖拽位移阈值修复", summary)
        self.assertNotIn("我来看看", summary)
        self.assertLessEqual(hook.display_width(summary), hook.SUMMARY_MAX_WIDTH)

    def test_transcript_extraction_reads_first_user_and_last_assistant(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            transcript = Path(tmp) / "session.jsonl"
            records = [
                {"type": "user", "message": {"role": "user", "content": "/clear"}},
                {
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [{"type": "text", "text": "帮我优化 hctui 侧边栏上下文预览卡"}],
                    },
                },
                {
                    "type": "assistant",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "thinking", "thinking": "internal thoughts"},
                            {"type": "tool_use", "name": "Read", "input": {}},
                            {"type": "text", "text": "已完成预览卡渲染与全部单元测试，等待确认效果。"},
                        ],
                    },
                },
            ]
            transcript.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n", encoding="utf-8")
            first_user, last_assistant = hook.extract_from_transcript(str(transcript))
            self.assertEqual(first_user, "帮我优化 hctui 侧边栏上下文预览卡")
            self.assertEqual(last_assistant, "已完成预览卡渲染与全部单元测试，等待确认效果。")


class HookFlowTests(unittest.TestCase):
    def test_user_prompt_submit_refreshes_goal_on_new_tasks_and_skips_trivial(self) -> None:
        written: list[tuple[str, dict[str, str]]] = []
        labels_store: dict[str, str] = {}

        def fake_get(_tid: str) -> dict[str, str]:
            return dict(labels_store)

        def fake_set(tid: str, labels: dict[str, str]) -> bool:
            written.append((tid, dict(labels)))
            labels_store.update(labels)
            return True

        with mock.patch.dict(os.environ, {"HCTUI_CONTEXT_LLM": "off"}, clear=False):
            os.environ.pop("HCTUI_CONTEXT_LLM_URL", None)
            first = hook.handle_hook(
                {"hook_event_name": "UserPromptSubmit", "prompt": "请帮我实现 OAuth 刷新重试"},
                terminal_id="t7",
                get_labels_fn=fake_get,
                set_labels_fn=fake_set,
            )
            self.assertIn(hook.LABEL_GOAL, first)
            self.assertEqual(written[0][0], "t7")
            self.assertEqual(labels_store[hook.LABEL_GOAL], "实现 OAuth 刷新重试")

            # Trivial confirmation must keep the existing goal untouched.
            ack = hook.handle_hook(
                {"hook_event_name": "UserPromptSubmit", "prompt": "好的"},
                terminal_id="t7",
                get_labels_fn=fake_get,
                set_labels_fn=fake_set,
            )
            self.assertEqual(ack, {})
            self.assertEqual(len(written), 1)
            self.assertEqual(labels_store[hook.LABEL_GOAL], "实现 OAuth 刷新重试")

            # Subsequent substantive task refreshes the goal automatically.
            second = hook.handle_hook(
                {"hook_event_name": "UserPromptSubmit", "prompt": "顺便也改一下日志格式"},
                terminal_id="t7",
                get_labels_fn=fake_get,
                set_labels_fn=fake_set,
            )
            self.assertEqual(second[hook.LABEL_GOAL], "顺便也改一下日志格式")
            self.assertEqual(len(written), 2)
            self.assertEqual(labels_store[hook.LABEL_GOAL], "顺便也改一下日志格式")

    def test_stop_writes_summary_and_backfills_missing_goal_from_transcript(self) -> None:
        written: dict[str, str] = {}
        with tempfile.TemporaryDirectory() as tmp:
            transcript = Path(tmp) / "t.jsonl"
            transcript.write_text(
                json.dumps({"type": "user", "message": {"role": "user", "content": "排查连接池超时"}}) + "\n",
                encoding="utf-8",
            )
            with mock.patch.dict(os.environ, {"HCTUI_CONTEXT_LLM": "off"}, clear=False):
                os.environ.pop("HCTUI_CONTEXT_LLM_URL", None)
                out = hook.handle_hook(
                    {
                        "hook_event_name": "Stop",
                        "last_assistant_message": "已定位超时根因并提高连接池上限，回归测试全过。",
                        "transcript_path": str(transcript),
                    },
                    terminal_id="t9",
                    get_labels_fn=lambda _tid: {},
                    set_labels_fn=lambda _tid, d: (written.update(d), True)[1],
                )
        self.assertEqual(out[hook.LABEL_GOAL], "排查连接池超时")
        self.assertIn("已定位超时根因", out[hook.LABEL_SUMMARY])
        self.assertEqual(written, out)

    def test_notification_enriches_generic_waiting_with_transcript_question(self) -> None:
        written: dict[str, str] = {}
        with tempfile.TemporaryDirectory() as tmp:
            transcript = Path(tmp) / "t.jsonl"
            transcript.write_text(
                json.dumps(
                    {
                        "type": "assistant",
                        "message": {"role": "assistant", "content": "是否需要同步迁移旧索引配置？"},
                    },
                    ensure_ascii=False,
                )
                + "\n",
                encoding="utf-8",
            )
            out = hook.handle_hook(
                {
                    "hook_event_name": "Notification",
                    "notification_type": "idle_prompt",
                    "message": "Claude is waiting for your input",
                    "transcript_path": str(transcript),
                },
                terminal_id="t4",
                get_labels_fn=lambda _tid: {},
                set_labels_fn=lambda _tid, d: (written.update(d), True)[1],
            )
        self.assertEqual(out[hook.LABEL_SUMMARY], "是否需要同步迁移旧索引配置？")

    def test_missing_terminal_id_is_silent_noop(self) -> None:
        called = False

        def fail_set(_tid: str, _d: dict[str, str]) -> bool:
            nonlocal called
            called = True
            return True

        out = hook.handle_hook(
            {"hook_event_name": "UserPromptSubmit", "prompt": "do something"},
            terminal_id="",
            set_labels_fn=fail_set,
        )
        self.assertEqual(out, {})
        self.assertFalse(called)


class HookOptionalLlmTests(unittest.TestCase):
    def test_parse_openai_and_anthropic_responses(self) -> None:
        openai_body = json.dumps(
            {"choices": [{"message": {"content": '{"goal": "修复拖拽重排", "summary": "单测全过，等待合入"}'}}]}
        ).encode("utf-8")
        self.assertEqual(
            hook.parse_llm_response(openai_body, "openai"),
            {hook.LABEL_GOAL: "修复拖拽重排", hook.LABEL_SUMMARY: "单测全过，等待合入"},
        )

        anthropic_body = json.dumps(
            {"content": [{"type": "text", "text": '```json\n{"goal": "优化预览卡", "summary": "支持悬停与键盘聚焦"}\n```'}]}
        ).encode("utf-8")
        self.assertEqual(
            hook.parse_llm_response(anthropic_body, "anthropic"),
            {hook.LABEL_GOAL: "优化预览卡", hook.LABEL_SUMMARY: "支持悬停与键盘聚焦"},
        )

    def test_llm_refiner_uses_claude_cli_by_default_and_respects_off(self) -> None:
        spawned: list[dict] = []
        with mock.patch.dict(os.environ, {"HCTUI_CONTEXT_LLM": "off"}, clear=False):
            os.environ.pop("HCTUI_CONTEXT_LLM_URL", None)
            hook.handle_hook(
                {"hook_event_name": "UserPromptSubmit", "prompt": "实现标签同步"},
                terminal_id="t1",
                get_labels_fn=lambda _t: {},
                set_labels_fn=lambda _t, _d: True,
                spawn_refiner_fn=spawned.append,
            )
            self.assertEqual(spawned, [], "HCTUI_CONTEXT_LLM=off must disable refiner")

        # Default (no HCTUI_CONTEXT_LLM env): automatically spawns claude-cli refiner with transcript context & model.
        with tempfile.TemporaryDirectory() as tmp:
            transcript = Path(tmp) / "session.jsonl"
            transcript.write_text(
                "\n".join(
                    [
                        json.dumps({"type": "user", "message": {"role": "user", "content": "希望当前模型自动总结任务备注"}}, ensure_ascii=False),
                        json.dumps(
                            {
                                "type": "assistant",
                                "message": {
                                    "role": "assistant",
                                    "model": "cjadk/gemini-4-neon",
                                    "content": [{"type": "text", "text": "方案 1 直接调工具，方案 2 后台静默总结。"}],
                                },
                            },
                            ensure_ascii=False,
                        ),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(hook, "find_claude_bin", return_value="/usr/local/bin/claude"):
                hook.handle_hook(
                    {"hook_event_name": "UserPromptSubmit", "prompt": "方案2。是的自动刷新", "transcript_path": str(transcript)},
                    terminal_id="t1",
                    get_labels_fn=lambda _t: {},
                    set_labels_fn=lambda _t, _d: True,
                    spawn_refiner_fn=spawned.append,
                )
            self.assertEqual(len(spawned), 1)
            self.assertEqual(spawned[0]["session_model"], "cjadk/gemini-4-neon")
            self.assertIn("方案 2 后台静默总结", spawned[0]["context"])
            self.assertEqual(spawned[0]["expected_goal"], "方案2 是的自动刷新")

        # Explicit URL still works.
        spawned.clear()
        with mock.patch.dict(
            os.environ,
            {"HCTUI_CONTEXT_LLM_URL": "http://127.0.0.1:11434/v1/chat/completions", "HCTUI_CONTEXT_LLM_MODEL": "qwen2.5:3b"},
            clear=False,
        ):
            hook.handle_hook(
                {"hook_event_name": "UserPromptSubmit", "prompt": "实现标签同步"},
                terminal_id="t1",
                get_labels_fn=lambda _t: {},
                set_labels_fn=lambda _t, _d: True,
                spawn_refiner_fn=spawned.append,
            )
            self.assertEqual(len(spawned), 1)
            self.assertEqual(spawned[0]["expected_goal"], "实现标签同步")

    def test_claude_cli_refiner_runs_headless_without_recursion(self) -> None:
        import stat
        import sys

        with tempfile.TemporaryDirectory() as tmp:
            env_dump = Path(tmp) / "env.json"
            fake_claude = Path(tmp) / "claude"
            fake_claude.write_text(
                f"#!{sys.executable}\n"
                "import json, os, sys\n"
                f"open({json.dumps(str(env_dump))}, 'w').write(json.dumps({{\n"
                "  'argv': sys.argv[1:],\n"
                "  'hc_tid': os.environ.get('HC_TERMINAL_ID'),\n"
                "  'child': os.environ.get('HCTUI_CONTEXT_HOOK_CHILD'),\n"
                "}))\n"
                "print('[claude-code:unrecognized_model] {\"model\":\"cjadk/gemini-4-neon\"}')\n"
                "print(json.dumps({'goal': '后台自动总结备注'}, ensure_ascii=False))\n",
                encoding="utf-8",
            )
            fake_claude.chmod(fake_claude.stat().st_mode | stat.S_IXUSR)

            with mock.patch.dict(
                os.environ,
                {"HC_TERMINAL_ID": "t8", "HCTUI_CLAUDE_BIN": str(fake_claude)},
                clear=True,
            ):
                cfg = hook._llm_config(session_model="cjadk/gemini-4-neon")
                assert cfg is not None
                self.assertEqual(cfg["style"], "claude-cli")
                self.assertEqual(cfg["model"], "cjadk/gemini-4-neon")

                writes: list[dict[str, str]] = []
                out = hook.run_refine_worker(
                    {
                        "terminal_id": "t8",
                        "prompt": "方案2。是的自动刷新",
                        "context": "Assistant: 方案 2 后台静默复用当前会话模型总结",
                        "reply": "",
                        "session_model": "cjadk/gemini-4-neon",
                        "allow_goal": True,
                        "allow_summary": False,
                        "expected_goal": "方案2。是的自动刷新",
                    },
                    get_labels_fn=lambda _tid: {hook.LABEL_GOAL: "方案2。是的自动刷新"},
                    set_labels_fn=lambda _tid, d: (writes.append(d), True)[1],
                )
                self.assertEqual(out, {hook.LABEL_GOAL: "后台自动总结备注"})
                self.assertEqual(writes, [{hook.LABEL_GOAL: "后台自动总结备注"}])

                recorded = json.loads(env_dump.read_text(encoding="utf-8"))
                self.assertIsNone(recorded["hc_tid"])
                self.assertEqual(recorded["child"], "1")
                self.assertIn("--safe-mode", recorded["argv"])
                self.assertIn("--no-session-persistence", recorded["argv"])
                self.assertIn("cjadk/gemini-4-neon", recorded["argv"])

                # Inside child worker env, handle_hook is a silent no-op.
                os.environ["HCTUI_CONTEXT_HOOK_CHILD"] = "1"
                self.assertEqual(
                    hook.handle_hook({"hook_event_name": "UserPromptSubmit", "prompt": "loop"}, terminal_id="t8"),
                    {},
                )

    def test_refine_worker_never_clobbers_manual_goal_edit_and_degrades_on_failure(self) -> None:
        writes: list[dict[str, str]] = []
        with mock.patch.dict(
            os.environ,
            {"HCTUI_CONTEXT_LLM_URL": "http://127.0.0.1:11434/v1/chat/completions"},
            clear=False,
        ):
            # Case 1: user manually changed hctui.goal while LLM was running -> goal is preserved, summary still updates.
            out = hook.run_refine_worker(
                {
                    "terminal_id": "t2",
                    "prompt": "raw",
                    "reply": "done",
                    "allow_goal": True,
                    "allow_summary": True,
                    "expected_goal": "自动初稿标题",
                    "expected_summary": "自动初稿结论",
                },
                llm_fn=lambda _cfg, _p, _r: {hook.LABEL_GOAL: "LLM润色标题", hook.LABEL_SUMMARY: "LLM润色结论"},
                get_labels_fn=lambda _tid: {hook.LABEL_GOAL: "用户刚手动改的标题", hook.LABEL_SUMMARY: "自动初稿结论"},
                set_labels_fn=lambda _tid, d: (writes.append(d), True)[1],
            )
            self.assertNotIn(hook.LABEL_GOAL, out)
            self.assertEqual(out.get(hook.LABEL_SUMMARY), "LLM润色结论")

            # Case 2: LLM fails (returns empty dict) -> silent no-op, no exception.
            out_fail = hook.run_refine_worker(
                {"terminal_id": "t2", "prompt": "raw", "reply": "done", "allow_goal": True, "expected_goal": "x"},
                llm_fn=lambda _cfg, _p, _r: {},
                get_labels_fn=lambda _tid: {},
                set_labels_fn=lambda _tid, d: (writes.append(d), True)[1],
            )
            self.assertEqual(out_fail, {})

    def test_reuses_claude_dialog_endpoint_and_models_without_qwen(self) -> None:
        base_env = {
            "ANTHROPIC_BASE_URL": "http://127.0.0.1:8080",
            "ANTHROPIC_AUTH_TOKEN": "tok_test_12345",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL": "traex/Seed-Code[1m]",
            "ANTHROPIC_MODEL": "cjadk/gemini-4-argon",
        }
        with mock.patch.dict(os.environ, base_env, clear=True), mock.patch.object(hook, "find_claude_bin", return_value=None):
            # Default (unset, no claude CLI): disabled.
            self.assertIsNone(hook._llm_config())

            # `HCTUI_CONTEXT_LLM=claude`: reuses ANTHROPIC_BASE_URL/v1/messages + Bearer auth + fast haiku model.
            os.environ["HCTUI_CONTEXT_LLM"] = "claude"
            cfg = hook._llm_config(session_model="cjadk/gemini-4-argon")
            assert cfg is not None
            self.assertEqual(cfg["url"], "http://127.0.0.1:8080/v1/messages")
            self.assertEqual(cfg["style"], "anthropic")
            self.assertEqual(cfg["auth_mode"], "bearer")
            self.assertEqual(cfg["model"], "traex/Seed-Code[1m]")
            headers, _ = hook.build_llm_request(cfg, "fix bug", "done")
            self.assertEqual(headers.get("Authorization"), "Bearer tok_test_12345")
            self.assertNotIn("x-api-key", headers)

            # `HCTUI_CONTEXT_LLM=session`: reuses the exact active dialog model (from payload/transcript/settings).
            os.environ["HCTUI_CONTEXT_LLM"] = "session"
            cfg_session = hook._llm_config(session_model="cjadk/gemini-4-neon")
            assert cfg_session is not None
            self.assertEqual(cfg_session["model"], "cjadk/gemini-4-neon")

            # Explicit `HCTUI_CONTEXT_LLM_MODEL` pins any model from the dialog picker without needing URL.
            os.environ.pop("HCTUI_CONTEXT_LLM", None)
            os.environ["HCTUI_CONTEXT_LLM_MODEL"] = "cjadk/gemini-3.7-flash"
            cfg_pin = hook._llm_config()
            assert cfg_pin is not None
            self.assertEqual(cfg_pin["url"], "http://127.0.0.1:8080/v1/messages")
            self.assertEqual(cfg_pin["model"], "cjadk/gemini-3.7-flash")

            # `HCTUI_CONTEXT_LLM=off` explicitly disables even if model is set.
            os.environ["HCTUI_CONTEXT_LLM"] = "off"
            self.assertIsNone(hook._llm_config())

        # `ANTHROPIC_API_KEY` uses `x-api-key` header and defaults to Anthropic API URL.
        with mock.patch.dict(
            os.environ,
            {
                "HCTUI_CONTEXT_LLM": "1",
                "ANTHROPIC_API_KEY": "sk-ant-test-key",
                "ANTHROPIC_SMALL_FAST_MODEL": "claude-haiku-4-5",
            },
            clear=True,
        ):
            cfg_key = hook._llm_config()
            assert cfg_key is not None
            self.assertEqual(cfg_key["url"], "https://api.anthropic.com/v1/messages")
            headers, _ = hook.build_llm_request(cfg_key, "task", "reply")
            self.assertEqual(headers.get("x-api-key"), "sk-ant-test-key")
            self.assertNotIn("Authorization", headers)

    def test_cli_subprocess_runs_with_fake_hc_and_handles_invalid_json_silently(self) -> None:
        import stat
        import subprocess
        import sys

        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "hc.log"
            fake_hc = Path(tmp) / "hc"
            fake_hc.write_text(
                "#!/bin/sh\n"
                f"echo \"$*\" >> {json.dumps(str(log))}\n"
                "if [ \"$1\" = \"get\" ]; then\n"
                "  echo '{\"address\":\"t5\",\"labels\":{}}'\n"
                "fi\n"
                "exit 0\n",
                encoding="utf-8",
            )
            fake_hc.chmod(fake_hc.stat().st_mode | stat.S_IXUSR)

            env = os.environ.copy()
            env["HC_TERMINAL_ID"] = "t5"
            env["HCTUI_HC_BIN"] = str(fake_hc)
            env["HCTUI_CONTEXT_LLM"] = "off"
            env.pop("HCTUI_CONTEXT_LLM_URL", None)

            proc = subprocess.run(
                [sys.executable, str(HOOK_PATH)],
                input=json.dumps({"hook_event_name": "UserPromptSubmit", "prompt": "帮我重构认证中间件"}),
                text=True,
                capture_output=True,
                env=env,
                check=False,
            )
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, "")
            logged = log.read_text(encoding="utf-8")
            self.assertIn("label t5 hctui.goal=重构认证中间件", logged)

            # Malformed JSON must exit 0 silently so Claude Code is never blocked.
            bad = subprocess.run(
                [sys.executable, str(HOOK_PATH)],
                input="{not-json",
                text=True,
                capture_output=True,
                env=env,
                check=False,
            )
            self.assertEqual(bad.returncode, 0)
            self.assertEqual(bad.stdout, "")


if __name__ == "__main__":
    unittest.main()
