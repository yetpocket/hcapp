//! Shipped JS descriptions and native rendering regressions.
use super::*;
use gpui::TestAppContext;
use herdr_shell::{ShellRuntime, plugin::DescriptionSession, policy::Policy};
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    time::Instant,
};


#[gpui::test]
fn mod_text_selection_stays_in_its_shell_root(cx: &mut TestAppContext) {
    use gpui::*;
    use gpui_base::{SelectableText, TextSelection, TextView, TextViewState};
    use herdr_shell::ShellRoot;

    struct Column {
        texts: Vec<Entity<TextViewState>>,
        label: &'static str,
    }
    impl Render for Column {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().flex().flex_col().size_full().gap(px(20.))
                .children(self.texts.iter().map(|text| TextView::new(text).scrollable(false).selectable(true)))
                .child(SelectableText::new("plain", format!("{} plain text", self.label)).document_order(u64::MAX))
        }
    }
    struct Columns {
        roots: Vec<Entity<ShellRoot>>,
    }
    impl Render for Columns {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().flex().size_full().children(self.roots.iter().map(|root| {
                div().w(px(240.)).h_full().child(root.clone())
            }))
        }
    }
    cx.update(herdr_shell::init);
    let mut texts = Vec::new();
    let (_, cx) = cx.add_window_view(|window, cx| {
        let roots = ["LEFT", "CENTER", "RIGHT"].into_iter().map(|label| {
            let blocks = ["first", "middle", "second"].into_iter().map(|block| {
                cx.new(|cx| TextViewState::markdown(&format!("{label} {block} block"), cx))
            }).collect::<Vec<_>>();
            texts.push(blocks.clone());
            let content = cx.new(|_| Column { texts: blocks, label }).into();
            cx.new(|cx| ShellRoot::new(content, window, cx))
        }).collect();
        Columns { roots }
    });
    cx.run_until_parked();
    let bounds = |column: usize, block: usize, cx: &mut VisualTestContext| {
        texts[column][block].read_with(cx, |text, _| text.bounds())
    };
    let start = bounds(1, 0, cx).origin + point(px(1.), px(10.));
    let inside = bounds(1, 2, cx);
    let neighbor = bounds(2, 2, cx);
    for end in [
        point(inside.right() - px(1.), inside.top() + px(10.)),
        point(neighbor.right() - px(1.), neighbor.top() + px(10.)),
        point(px(900.), px(400.)),
        point(px(-20.), px(400.)),
    ] {
        cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(end, Some(MouseButton::Left), Modifiers::default());
        cx.simulate_mouse_up(end, MouseButton::Left, Modifiers::default());
        cx.run_until_parked();
        let copied = cx.update(|window, cx| TextSelection::selected_text(window, cx));
        assert!(copied.contains("CENTER first block"), "{copied:?}");
        assert!(copied.contains("CENTER middle block"), "end {end:?}: {copied:?}");
        assert!(copied.contains("CENTER second block"), "end {end:?}: {copied:?}");
        assert!(!copied.contains("LEFT") && !copied.contains("RIGHT"), "{copied:?}");
        if end.y == px(400.) {
            assert!(copied.contains("CENTER plain text"), "{copied:?}");
        }
        cx.simulate_mouse_move(neighbor.center(), None, Modifiers::default());
        assert_eq!(cx.update(|window, cx| TextSelection::selected_text(window, cx)), copied);
    }
}

struct Staged(PathBuf);
impl Staged {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = crate::test_tmp().join(format!(
            "herdr-render-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        let staged = Self(path);
        for (folder, files) in [("mods", DEFAULT_MODS), ("frame", FRAME_MODS)] {
            for (name, bytes) in files {
                let path = staged.0.join(folder).join(name);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, bytes).unwrap();
            }
        }
        staged
    }
    fn entries(&self) -> Vec<String> {
        let mut entries = Vec::new();
        for folder in ["mods", "frame"] {
            for entry in std::fs::read_dir(self.0.join(folder)).unwrap() {
                let entry = entry.unwrap();
                assert!(entry.path().join("main.js").is_file(), "missing main.js: {:?}", entry.path());
                entries.push(format!("{folder}/{}", entry.file_name().to_str().unwrap()));
            }
        }
        entries.sort();
        entries
    }
    fn wrapper(&self, entry: &str, setup: &str) -> PathBuf {
        let dir = self.0.clone();
        std::fs::write(dir.join("main.js"), format!(
            "import Real from './{entry}/main.js'; export default class Scenario extends Real {{ init(props, cx) {{ super.init(props, cx); {setup} }} }}"
        )).unwrap();
        dir
    }
}
impl Drop for Staged {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

#[derive(Default)]
struct Calls {
    unexpected: Vec<String>,
    effects: Vec<(String, Vec<Value>)>,
    shared: BTreeMap<String, Value>,
}

fn updates(app: &str, core: &str) -> Value {
    json!({
        "app": {"version":"0.1.0", "updates":app != "source", "ready": (app == "ready").then_some("0.1.1")},
        "core": {"version":"0.1.5", "ready":(core == "ready").then_some("0.1.6"), "managed":(core == "managed").then_some("homebrew"), "error":(core == "error").then_some("offline"), "updating":core == "updating"},
        "checked":1700000000, "checks":app != "source", "checking":false
    })
}

fn fixture(populated: bool, props: Value, update: Value) -> BTreeMap<String, Value> {
    let program =
        json!({"key":"pi", "name":"Pi", "icon":null, "tint":true, "tile":"#334455", "color":"#aabbcc", "shell":false, "agent":true});
    let mut values = BTreeMap::from([
        ("props".into(), props),
        ("checking".into(), json!(false)),
        ("machines".into(), json!([{ "name": null, "layout": "ready" }])),
        ("spaces".into(), json!([])), ("recentSpaces".into(), json!([])), ("agents".into(), json!([])), ("terminals".into(), json!([])), ("terminalRows".into(), Value::Null), ("panes".into(), json!([])), ("focused".into(), Value::Null),
        ("layout".into(), serde_json::from_str(include_str!("../../defaults/layouts/main.json")).unwrap()),
        ("layoutOptions".into(), json!({})),
        ("layouts".into(), json!(crate::window::shipped_layouts())),
        ("theme".into(), serde_json::to_value(&*crate::settings::theme()).unwrap()),
        ("settings".into(), serde_json::to_value(crate::settings::Settings::default()).unwrap()),
        ("themes".into(), json!([{"name":"graphite", "colors": &*crate::settings::theme()}])),  ("fonts".into(), json!(["Monospace", "Sans"])),
        ("updates".into(), update),
        ("telemetry".into(), json!({"enabled":true,"setting":true,"sends":true,"off_because":null,"endpoint":"https://invalid.example", "draft":{},"queued":[],"last_sent":null})),
        ("window".into(), json!({"platform":"linux","titlebar":"none","buttons":true,"maximized":false,"fullscreen":false,"active":true,"visible":true})),
        ("placement".into(), Value::Null),
        ("home".into(), json!("/fixture")), ("appHome".into(), json!("/fixture/app")),
        ("keys".into(), Value::Array(serde_json::from_str::<BTreeMap<String, BTreeMap<String, String>>>(include_str!("../../defaults/keys.json")).unwrap().into_iter().flat_map(|(section, bindings)| bindings.into_iter().map(move |(keys, action)| json!({"section":section,"keys":keys,"action":action}))).collect())),
        ("commands".into(), Value::Array(crate::commands::COMMANDS.iter().map(|c| json!({"name":c.name,"about":c.about,"args":c.args.iter().map(|a| json!({"name":a.name,"required":a.required})).collect::<Vec<_>>()})).collect())),
    ]);
    if populated {
        values.insert("spaces".into(), json!([
            {"id":"s1","index":1,"name":"Local","folder":"/fixture/project","machine":null,"branch":"main","active":true,"status":"working","tabs":[{"id":"tab1","index":1,"name":"Build","active":true,"status":"working","panes":1,"zoomed":false,"settled":false,"settled_at":null,"changed_at":1700000000000i64,"working_since":1700000000000i64}]},
            {"id":"s2","index":2,"name":"Remote","folder":"/remote/project","machine":"remote","branch":null,"active":false,"status":"done","tabs":[{"id":"tab2","index":1,"name":"Done","active":true,"status":"done","panes":1,"zoomed":false,"settled":false,"settled_at":null,"changed_at":null,"working_since":null}]}
        ]));
        values.insert("panes".into(), json!([{"pane":"p1","terminal":"t1","tab":"tab1","title":"Build","cwd":"/fixture/project","branch":"main","status":"working","app":"pi","program":program,"running":null,"focused":true,"zoomed":false}, {"pane":"p2","terminal":"t2","tab":"tab2","title":"Remote task","cwd":"/remote/project","branch":null,"status":"done","app":"pi","program":program,"running":null,"focused":false,"zoomed":false}]));
        values.insert("terminals".into(), json!([{"address":"t1","name":"Build","title":"Build","argv":["pi"],"parent":null,"labels":{},"state":"running","status":"working","report":{"app":"pi"},"program":program,"cwd":"/fixture/project"}, {"address":"t2","name":"Remote task","title":"Remote task","argv":["pi"],"parent":null,"labels":{},"state":"running","status":"done","report":{"app":"pi"},"program":program,"cwd":"/remote/project"}]));
        values.insert("agents".into(), json!([{"address":"t1","pane":"p1","space":"s1","space_name":"Local","tab":"tab1","tab_index":1,"tab_name":"Build","status":"working","app":"pi","program":program,"title":"Build","seq":1,"labels":{},"focused":true}, {"address":"t2","pane":"p2","space":"s2","space_name":"Remote","tab":"tab2","tab_index":1,"tab_name":"Done","status":"done","app":"pi","program":program,"title":"Remote task","seq":2,"labels":{},"focused":false}]));
        values.insert(
            "focused".into(),
            json!({"space":"s1","tab":"tab1","pane":"p1","terminal":"t1","agent":"t1","shown":null,"cwd":"/fixture/project"}),
        );
    }
    values
}

fn module(values: BTreeMap<String, Value>, calls: Rc<RefCell<Calls>>) -> HostModule {
    let settings_frame = values.contains_key("unavailableLayoutOptions");
    let mut module = HostModule::new("herdr");
    for (name, value) in values {
        module = module.function(name, move |_| Ok(to_host(&value)));
    }
    module = module.function("feedbackPreview", |a| {
        Ok(to_host(
            &json!({"available":true,"body":{"message":a.string(0)?,"email":a.string(1)?}}),
        ))
    });
    let shared = calls.clone();
    module = module.function("shared", move |a| {
        Ok(shared.borrow().shared.get(a.string(0)?).map(to_host).unwrap_or(HostValue::Null))
    });
    let shared = calls.clone();
    module = module.function("setShared", move |a| {
        shared.borrow_mut().shared.insert(a.string(0)?.into(), from_host(a.value(1)?));
        Ok(HostValue::Null)
    });
    for name in ["run", "playSound", "setAgentOrder", "setWindowTitle", "setBadge", "openOverlay", "closeOverlay", "notify", "presentUpdateNotes", "streamStart", "streamStop"] {
        let calls = calls.clone();
        module = module.function(name, move |a| {
            if name == "run" {
                let command = a.string(0)?;
                let command = crate::commands::find(command).unwrap_or_else(|| panic!("unknown shipped mod command {command}"));
                let args = a.get(1).map(from_host).unwrap_or(Value::Null);
                crate::commands::validate_args(command, &args).unwrap();
            }
            calls
                .borrow_mut()
                .effects
                .push((name.into(), (0..2).filter_map(|i| a.get(i).map(from_host)).collect()));
            Ok(if name == "openOverlay" || name == "notify" {
                "fixture-overlay".into()
            } else if name == "streamStart" {
                "fixture-stream".into()
            } else {
                HostValue::Null
            })
        });
    }
    for name in ["feedbackPasteImage", "feedbackClearImages", "feedbackAttachImages", "pasteClipboard", "stageImage"] {
        module = module.function(name, |_| Ok(HostValue::Null));
    }
    module = module.async_function("feedbackPickImages", |_| Ok(async { Ok(HostValue::Array(vec![])) }));
    module = module.async_function("knownAgents", |_| Ok(async { Ok(HostValue::Array(vec![])) }));
    module = module.async_function("pickFolder", |_| Ok(async { Ok(HostValue::Null) }));
    module = module.async_function("pickFiles", |_| Ok(async { Ok(HostValue::Null) }));
    module = module.async_function("streamNext", |_| Ok(async { Ok(HostValue::Null) }));
    module = module.async_function("nextCommand", |_| Ok(std::future::pending::<herdr_shell::HostResult>()));
    module = module.cancellable_async_function("watchFolder", HostValue::Array(vec![]), |_| Ok(std::future::pending::<herdr_shell::HostResult>()));
    for name in ["exec", "hc", "readTextFile", "writeTextFile", "sendFeedback"] {
        let calls = calls.clone();
        module = module.async_function(name, move |a| {
            let first = a.get(0).map(from_host).unwrap_or(Value::Null);
            let reply = match name {
                "readTextFile"
                    if first == "/fixture/app/settings.json"
                        || first == "/fixture/.ssh/config"
                        || first == "/fixture/.claude/settings.json"
                        || first == "/fixture/.codex/config.toml"
                        || first == "/fixture/.codex/models.json" =>
                {
                    Some(Value::Null)
                }
                "writeTextFile" if first == "/fixture/app/settings.json" => Some(Value::Null),
                "readTextFile" => first
                    .as_str()
                    .and_then(|p| p.strip_prefix("/fixture/app/layouts/"))
                    .and_then(|p| p.strip_suffix(".json"))
                    .filter(|n| crate::window::shipped_layouts().contains(n))
                    .map(|_| json!("{}")),
                "hc" if first == json!(["machine", "ls", "--json"]) => {
                    Some(json!({"code":0,"stdout":"{\"machines\":[{\"name\":\"remote\",\"state\":\"online\"}]}","stderr":""}))
                }
                "hc" if first == json!(["machine", "add", "host", "--json"]) => {
                    Some(json!({"code":1,"stdout":"{\"error\":{\"kind\":\"host_key\",\"message\":\"unknown host key\"}}","stderr":""}))
                }
                "hc" if first.as_array().is_some_and(|a| a.first() == Some(&json!("get")) && a.last() == Some(&json!("--json"))) => {
                    Some(json!({"code":0,"stdout":"{\"pid\":1234}","stderr":""}))
                }
                "hc" if first.as_array().is_some_and(|a| a.first() == Some(&json!("read"))) => {
                    Some(json!({"code":0,"stdout":"","stderr":""}))
                }
                // The files panel lists a folder with sh: kind and name pairs.
                "exec" if first == "sh" && a.get(1).map(from_host).and_then(|v| v.get(2).cloned()) == Some(json!("files")) => {
                    Some(json!({"code":0,"stdout":"d\u{0}src\u{0}f\u{0}README.md\u{0}","stderr":""}))
                }
                // The chat mod polls the linked terminal's live session transcript with sh.
                "exec" if first == "sh" && a.get(1).map(from_host).and_then(|v| v.get(2).cloned()) == Some(json!("chat-sync")) => {
                    Some(json!({"code":0,"stdout":"NONE\n","stderr":""}))
                }
                // The sidebar polls external terminal agents with python3.
                "exec" if first == "python3" && a.get(1).map(from_host).and_then(|v| v.get(2).cloned()) == Some(json!("external-agents-discover")) => {
                    Some(json!({"code":0,"stdout":"[]","stderr":""}))
                }
                "exec" if first == "wsl.exe" && a.get(1).map(from_host) == Some(json!(["--list", "--quiet"])) => {
                    Some(json!({"code":0,"stdout":"Ubuntu\nDebian\ndocker-desktop\n","stderr":""}))
                }
                "exec"
                    if first == "git"
                        && [
                            json!(["rev-parse", "--show-toplevel"]),
                            json!(["rev-parse", "--path-format=absolute", "--show-toplevel"]),
                            json!(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
                            json!(["status", "--porcelain=v2", "--branch"]),
                            json!(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"]),
                            json!(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"]),
                            json!(["rev-parse", "--abbrev-ref", "HEAD"]),
                            json!(["ls-files", "--cached", "--others", "--exclude-standard"]),
                        ]
                        .contains(&a.get(1).map(from_host).unwrap_or(Value::Null)) =>
                {
                    Some(json!({"code":128,"stdout":"","stderr":"fixture: not a git repository"}))
                }
                "exec" if first == "find" || first == "ls" => {
                    Some(json!({"code":0,"stdout":"","stderr":""}))
                }
                _ => None,
            };
            let result = if let Some(reply) = reply {
                Ok(to_host(&reply))
            } else {
                let message = format!("unexpected {name}: {first}, {:?}", a.get(1));
                calls.borrow_mut().unexpected.push(message.clone());
                Err(HostError::new(message))
            };
            Ok(std::future::ready(result))
        });
    }
    if settings_frame {
        module.declarations(super::settings_frame_declarations())
    } else {
        module.declarations(DECLARATIONS)
    }
}

#[gpui::test]
fn mod_copies_share_code_without_sharing_props_state_or_lifetime(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let root = staged.0.join("cache");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.js"), r#"
import { View, div } from 'gpui-kit';
import { props, mark, next } from 'copy';
const evaluation = mark();
const row = globalThis.__template(value => div().child(value));
export default class Panel extends View {
  init(_, cx) {
    if (props() === 'bad') throw Error('bad props');
    this.count = 0;
    this.count++;
    this.async = 'waiting';
    cx.spawn(async cx => { await next(); this.async = props(); cx.notify(); });
  }
  render() { return row(props() + ':' + this.count + ':' + evaluation + ':' + this.async); }
}
"#).unwrap();
    let marks = Rc::new(Cell::new(0));
    let policy = |name: &'static str| {
        let marks = marks.clone();
        Policy::new().with_host_module(HostModule::new("copy")
            .function("props", move |_| Ok(name.into()))
            .function("mark", move |_| { marks.set(marks.get() + 1); Ok((marks.get() as f64).into()) })
            .async_function("next", |_| Ok(std::future::ready(Ok(HostValue::Null))))
        ).unwrap()
    };
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let (first, mut second) = window.update(cx, |_, window, cx| {
        let mut first = DescriptionSession::load(runtime.clone(), &root, policy("A"), window, cx).unwrap();
        let mut second = DescriptionSession::load(runtime.clone(), &root, policy("B"), window, cx).unwrap();
        assert!(first.describe(window, cx).unwrap().contains("A:1:1"));
        assert!(second.describe(window, cx).unwrap().contains("B:1:1"));
        assert!(DescriptionSession::load(runtime.clone(), &root, policy("bad"), window, cx).is_err());
        (first, second)
    }).unwrap();
    cx.run_until_parked();
    drop(first);
    cx.run_until_parked();
    window.update(cx, |_, window, cx| {
        let tree = second.describe(window, cx).unwrap();
        assert!(tree.contains("B:1:1:B"), "{tree}");
    }).unwrap();
    drop(second);
    cx.run_until_parked();
    window.update(cx, |_, window, cx| {
        let mut reopened = DescriptionSession::load(runtime.clone(), &root, policy("C"), window, cx).unwrap();
        assert!(reopened.describe(window, cx).unwrap().contains("C:1:1"));
    }).unwrap();
    assert_eq!(marks.get(), 1, "reopening and failed init must reuse evaluated code");
    window.update(cx, |_, window, _| window.remove_window()).unwrap();
    cx.run_until_parked();
}

#[gpui::test]
fn changes_retries_when_the_files_copy_owning_its_git_scan_closes_or_reloads(cx: &mut TestAppContext) {
    use std::time::Duration;

    cx.update(herdr_shell::init);
    for started in [false, true] {
        for reload in [false, true] {
            let staged = Staged::new();
            let runtime = ShellRuntime::new_isolated().unwrap();
            let files_entry = staged.0.join("mods/files/main.js");
            let files_source = std::fs::read_to_string(&files_entry).unwrap();
            // GPUI advances the timers, so use the same clock for scan timestamps.
            // Files loads first and sets Date.now() for both mods in this VM.
            std::fs::write(
                &files_entry,
                format!("import {{ now }} from 'test-clock'; Date.now = now;\n{files_source}"),
            ).unwrap();
            let revision = Rc::new(Cell::new(0));
            let source_revision = revision.clone();
            runtime.set_source_revision_provider(move |_| Some(source_revision.get()));
            let git_calls = Rc::new(Cell::new(0));
            let calls = git_calls.clone();
            let preview_reads = Rc::new(Cell::new(0));
            let reads = preview_reads.clone();
            let mut values = fixture(true, Value::Null, updates("current", "current"));
            values.insert("focused".into(), Value::Null);
            // Standalone layout (no center diff stack) exercises inline preview recovery.
            values.insert("layout".into(), json!({"root": {"id": "standalone", "type": "block"}}));
            let herdr = module(values, Rc::new(RefCell::new(Calls::default())))
                .async_function("exec", move |a| {
                    let args = strings(a.get(1));
                    let (code, output, blocked) = if a.string(0)? == "sh" {
                        (0, "f\0recovered.txt\0", false)
                    } else if args.iter().any(|arg| arg == "--show-toplevel") {
                        (0, "/fixture/project\n", false)
                    } else if args.iter().any(|arg| arg == "status") {
                        calls.set(calls.get() + 1);
                        (0, "?? recovered.txt\0", started && calls.get() == 1)
                    } else {
                        assert!(
                            args.iter().any(|arg| matches!(
                                arg.as_str(),
                                "symbolic-ref" | "rev-parse" | "rev-list" | "log" | "for-each-ref" | "config" | "remote"
                            )),
                            "{args:?}"
                        );
                        (1, "", false)
                    };
                    Ok(async move {
                        if blocked {
                            std::future::pending().await
                        } else {
                            Ok(to_host(&json!({"code":code,"stdout":output,"stderr":""})))
                        }
                    })
                })
                .async_function("readTextFile", move |a| {
                    assert_eq!(a.string(0)?, "/fixture/project/recovered.txt");
                    reads.set(reads.get() + 1);
                    Ok(std::future::ready(Ok("recovered diff".into())))
                });
            let executor = cx.executor();
            let epoch = executor.now();
            let clock = HostModule::new("test-clock").function("now", move |_| {
                Ok((executor.now().duration_since(epoch).as_millis() as f64).into())
            });
            let policy = Policy::new()
                .with_host_module(herdr).unwrap()
                .with_host_module(clock).unwrap();
            herdr_shell::policy::set_default(policy);

            let window = cx.add_window(|_, _| Empty);
            let mut visual = gpui::VisualTestContext::from_window(window.into(), cx);
            let files = visual.update(|window, cx| {
                runtime.try_load(staged.0.join("mods/files"), window, cx).unwrap()
            });
            visual.run_until_parked();
            let changes = visual.update(|window, cx| {
                let root = runtime.try_load(staged.0.join("mods/changes"), window, cx).unwrap();
                let view: gpui::Entity<herdr_shell::ScriptView> = root.read(cx).content().clone().downcast().unwrap();
                window.replace_root(cx, |_, _| RootedView(root));
                view
            });
            visual.run_until_parked();
            if started {
                visual.executor().advance_clock(Duration::from_millis(25));
                visual.run_until_parked();
            }
            assert_eq!(git_calls.get(), usize::from(started));

            visual.update(|window, cx| {
                if reload {
                    std::fs::write(&files_entry, r#"
                        import { View, div } from "gpui-kit";
                        export default class extends View { render() { return div(); } }
                    "#).unwrap();
                    revision.set(1);
                    runtime.reload_now(&files, window, cx).unwrap();
                } else {
                    runtime.close_now(&files, Instant::now() + Duration::from_millis(250), window, cx);
                }
            });
            drop(files);
            visual.run_until_parked();
            for _ in 0..4 {
                visual.executor().advance_clock(Duration::from_millis(50));
                visual.run_until_parked();
            }
            assert_eq!(git_calls.get(), 1 + usize::from(started), "started={started}, reload={reload}");
            let tree = visual.update(|window, cx| {
                window.draw(cx).clear(cx);
                changes.read(cx).snapshot().unwrap().debug_tree()
            });
            assert!(tree.contains("recovered.txt"), "{tree}");
            assert_eq!(preview_reads.get(), 1, "started={started}, reload={reload}");
            visual.update(|window, _| window.remove_window());
        }
    }
}

#[gpui::test]
fn changes_renders_source_control_groups_tree_graph_and_popovers(cx: &mut TestAppContext) {
    use std::time::Duration;

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let runtime = ShellRuntime::new_isolated().unwrap();
    std::fs::write(staged.0.join("main.js"), r#"
import { View } from "gpui-kit";
import { nextCommand, setShared } from "herdr";
import Changes from "./mods/changes/main.js";
export default class extends View {
  init(props, cx) {
    this.view = new Changes();
    this.view.init(props, cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "tree") this.view.toggleViewMode(cx);
        else if (cmd === "branch") this.view.openBranchPopover(cx);
        else if (cmd === "commit-menu") { this.view.popover = { kind: "commit" }; cx.notify(); }
        else if (cmd === "more-menu") { this.view.popover = { kind: "more" }; cx.notify(); }
        else if (cmd === "confirm") this.view.confirmDiscardAll(cx);
        else if (cmd === "open-file") { this.view.confirmState = null; this.view.popover = null; this.view.openFileDiff("changes", "src/both.rs", cx); }
        else if (cmd === "expand") this.view.toggleCommit("def4567890123", cx);
        else if (cmd === "file-tree") { this.view.commitFileLayout = "tree"; cx.notify(); }
        else if (cmd === "merges") this.view.toggleMergeCommits(cx);
        else if (cmd === "group-diff") this.view.viewGroupDiff("changes", cx);
        else if (cmd === "hover") this.view.setHoveredRow("changes:src/both.rs", true, cx);
        else if (cmd === "multi-repo") {
          this.view.repos.push({ root: "/fixture/other", name: "other", branch: "dev", dirty: 1 });
          this.view.visibleRepos.add("/fixture/other");
          this.view.repoSnapshots.set("/fixture/other", {
            groups: { merge: [], staged: [], changes: [{ path: "other.txt", status: "M", add: 1, del: 0 }] },
            files: [], hasHead: true,
          });
          this.view.ensureExtraComposer(this.view.sourceFor("/fixture/other"));
          cx.notify();
        }
        else if (cmd === "noop") { setShared("debug.tick", Date.now()); cx.notify(); }
      }
    });
  }
  render(cx) { return this.view.render(cx); }
}
"#).unwrap();
    let (cmd_tx, cmd_rx) = async_channel::unbounded::<String>();
    let mut values = fixture(true, Value::Null, updates("current", "current"));
    values.insert("focused".into(), Value::Null);
    let calls = Rc::new(RefCell::new(Calls::default()));
    let rx_for_mod = cmd_rx.clone();
    let herdr = module(values, calls.clone())
        .async_function("nextCommand", move |_| {
            let rx = rx_for_mod.clone();
            Ok(async move {
                match rx.recv().await {
                    Ok(cmd) => Ok(cmd.into()),
                    Err(_) => std::future::pending().await,
                }
            })
        })
        .async_function("exec", move |a| {
            let args = strings(a.get(1));
            let (code, output) = if args.iter().any(|arg| arg == "--show-toplevel") {
                (0, "/fixture/project\n".to_string())
            } else if args.iter().any(|arg| arg == "status") {
                (0, "M  src/staged.rs\0MM src/both.rs\0 M src/dirty.rs\0?? src/new.rs\0UU src/conflict.rs\0".to_string())
            } else if args.iter().any(|arg| arg == "symbolic-ref") {
                (0, "feat/scm\n".to_string())
            } else if args.iter().any(|arg| arg == "rev-parse") && args.iter().any(|arg| arg == "@{u}") {
                (0, "origin/feat/scm\n".to_string())
            } else if args.iter().any(|arg| arg == "rev-parse") && args.iter().any(|arg| arg == "HEAD") {
                (0, "abc1234\n".to_string())
            } else if args.iter().any(|arg| arg == "rev-parse") {
                (1, String::new())
            } else if args.iter().any(|arg| arg == "rev-list") && args.iter().any(|arg| arg == "--count") {
                (0, "1\t2\n".to_string())
            } else if args.iter().any(|arg| arg == "rev-list") {
                (0, "abc1234567890\n".to_string())
            } else if args.iter().any(|arg| arg == "log") {
                (0, "abc1234567890\x1fabc1234\x1fparent1\x1fHEAD -> feat/scm, origin/feat/scm\x1fAlice\x1f5m ago\x1ffeat: source control\x1edef4567890123\x1fdef4567\x1fp1 p2\x1f\x1fBob\x1f6m ago\x1fmerge topic\x1e".to_string())
            } else if args.iter().any(|arg| arg == "diff-tree") && args.iter().any(|arg| arg == "--numstat") {
                (0, "3\t1\tsrc/both.rs\0".to_string())
            } else if args.iter().any(|arg| arg == "diff-tree") {
                (0, "M\0src/both.rs\0".to_string())
            } else if args.iter().any(|arg| arg == "for-each-ref") {
                (0, "refs/heads/feat/scm\x1ffeat/scm\x1f*\x1forigin/feat/scm\x1f[ahead 2, behind 1]\x1fabc1234\x1ffeat\nrefs/heads/main\x1fmain\x1f \x1forigin/main\x1f\x1fdef5678\x1finit\n".to_string())
            } else if args.iter().any(|arg| arg == "diff") && args.iter().any(|arg| arg == "--numstat") {
                (0, "3\t1\tsrc/both.rs\02\t0\tsrc/dirty.rs\0".to_string())
            } else if args.iter().any(|arg| arg == "diff") {
                (0, "diff --git a/src/both.rs b/src/both.rs\n--- a/src/both.rs\n+++ b/src/both.rs\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n".to_string())
            } else {
                (0, String::new())
            };
            Ok(async move {
                Ok(to_host(&json!({"code": code, "stdout": output, "stderr": ""})))
            })
        })
        .async_function("readTextFile", |_| Ok(std::future::ready(Ok("hello\n".into()))));
    herdr_shell::policy::set_default(Policy::new().with_host_module(herdr).unwrap());

    let window = cx.add_window(|_, _| Empty);
    let mut visual = gpui::VisualTestContext::from_window(window.into(), cx);
    let changes = visual.update(|window, cx| {
        let root = runtime.try_load(staged.0.clone(), window, cx).unwrap();
        let view: gpui::Entity<herdr_shell::ScriptView> = root.read(cx).content().clone().downcast().unwrap();
        window.replace_root(cx, |_, _| RootedView(root));
        view
    });
    visual.run_until_parked();
    visual.executor().advance_clock(Duration::from_millis(100));
    visual.run_until_parked();

    let draw = |visual: &mut gpui::VisualTestContext| {
        visual.update(|window, cx| {
            window.draw(cx).clear(cx);
        });
        visual.run_until_parked();
        visual.update(|_, cx| changes.read(cx).snapshot().unwrap().debug_tree())
    };

    // Let the folder, repository discovery and metadata loads land before asserting.
    let mut tree = String::new();
    for _ in 0..20 {
        tree = draw(&mut visual);
        if tree.contains("feat/scm") && tree.contains("Repositories") { break; }
        cmd_tx.try_send("noop".into()).unwrap();
        visual.run_until_parked();
        visual.executor().advance_clock(Duration::from_millis(100));
    }
    assert!(tree.contains("Merge Changes"), "{tree}");
    assert!(tree.contains("Staged Changes"), "{tree}");
    assert!(tree.contains("Changes"), "{tree}");
    let file_row = tree.lines().find(|line| line.contains("scm-file-changes-src/both.rs")).expect("a file row in the flat list");
    assert!(file_row.contains(".pl[Number(25.0)]"), "list-view file names line up with the group label: {file_row}");

    for (cmd, expected) in [
        ("tree", "src"),
        ("branch", "LOCAL BRANCHES"),
        ("commit-menu", "Undo Last Commit"),
        ("more-menu", "PULL, PUSH & SYNC"),
        ("confirm", "Discard Changes"),
        ("hover", "scm-stage-src/both.rs"),
        ("multi-repo", "other.txt"),
    ] {
        cmd_tx.try_send(cmd.into()).unwrap();
        visual.run_until_parked();
        draw(&mut visual);
        visual.run_until_parked();
        let snap = draw(&mut visual);
        assert!(snap.contains(expected), "cmd={cmd} missing {expected}:\n{snap}");
    }

    let tree = draw(&mut visual);
    assert!(tree.contains("feat/scm"), "{tree}");
    assert!(tree.contains("↓1↑2"), "{tree}");
    assert!(tree.contains("Commits"), "{tree}");
    assert!(tree.contains("feat: source control"), "{tree}");
    assert!(tree.contains("merge topic"), "{tree}");
    assert!(tree.contains("path stroke"), "no commit graph: {tree}");

    // Expanding a commit shows its parents, stats, and files (as a tree on request).
    cmd_tx.try_send("expand".into()).unwrap();
    visual.run_until_parked();
    let snap = draw(&mut visual);
    assert!(snap.contains("Parents: p1 p2"), "{snap}");
    assert!(snap.contains("1 file · +3 −1"), "{snap}");
    assert!(snap.contains("both.rs"), "{snap}");
    cmd_tx.try_send("file-tree".into()).unwrap();
    visual.run_until_parked();
    let snap = draw(&mut visual);
    assert!(snap.contains("scm-cdir-"), "{snap}");

    // Hide merge commits drops the merge row and its graph lane.
    cmd_tx.try_send("merges".into()).unwrap();
    visual.run_until_parked();
    let snap = draw(&mut visual);
    assert!(!snap.contains("merge topic"), "{snap}");

    // "View Changes" steps through the group's files in one diff tab.
    cmd_tx.try_send("group-diff".into()).unwrap();
    visual.run_until_parked();
    let recorded = calls.borrow();
    let multi = &recorded.shared.get("changes.diff").and_then(|v| v.get("multi")).cloned().unwrap_or(Value::Null);
    assert_eq!(multi.get("group").and_then(Value::as_str), Some("changes"), "{multi:?}");
    assert!(multi.get("entries").and_then(Value::as_array).is_some_and(|e| e.len() >= 2), "{multi:?}");
    drop(recorded);

    // Clicking a file in the default layout opens the diff in its own tab.
    cmd_tx.try_send("open-file".into()).unwrap();
    visual.run_until_parked();
    let recorded = calls.borrow();
    assert!(
        recorded.effects.iter().any(|(name, args)| name == "run"
            && args.first().and_then(|v| v.as_str()) == Some("tab.new")
            && args.get(1) == Some(&json!({"name": "Changes", "mod": "changes", "props": {"role": "diff", "tab": true}}))),
        "expected tab.new to open the diff tab, got {:?}",
        recorded.effects
    );
    assert_eq!(
        recorded.shared.get("changes.diff").and_then(|v| v.get("path")).and_then(|v| v.as_str()),
        Some("src/both.rs")
    );
    drop(recorded);

    visual.update(|window, _| window.remove_window());
}

#[gpui::test]
fn changes_center_diff_renders_split_and_inline_modes_in_gpui(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let runtime = ShellRuntime::new_isolated().unwrap();
    std::fs::write(staged.0.join("main.js"), r#"
import { View } from "gpui-kit";
import { nextCommand, setShared } from "herdr";
import Changes from "./mods/changes/main.js";
export default class extends View {
  init(_props, cx) {
    setShared("changes.diff", {
      root: "/fixture/project",
      on: null,
      kind: "changes",
      path: "src/app.ts",
      fresh: false,
      binary: false,
      hasBoth: true,
      hasHead: true,
      rev: 1,
      multi: {
        group: "changes",
        entries: [
          { kind: "changes", path: "src/app.ts", fresh: false, binary: false },
          { kind: "changes", path: "src/other.ts", fresh: false, binary: false },
        ],
        index: 0,
      },
    });
    this.view = new Changes();
    this.view.init({ role: "diff" }, cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "inline") this.view._diffView.setLayoutMode("inline", cx);
        else if (cmd === "split") this.view._diffView.setLayoutMode("split", cx);
        else if (cmd === "hunk-menu") this.view._diffView.openHunkMenu(0, "changes", cx);
        else if (cmd === "confirm-discard") this.view._diffView.confirmDiscardFile(cx);
        else if (cmd === "next-file") this.view._diffView.stepFile(1, cx);
      }
    });
  }
  render(cx) { return this.view.render(cx); }
}
"#).unwrap();
    let (cmd_tx, cmd_rx) = async_channel::unbounded::<String>();
    let mut values = fixture(true, Value::Null, updates("current", "current"));
    values.insert("focused".into(), Value::Null);
    let rx_for_mod = cmd_rx.clone();
    let herdr = module(values, Rc::new(RefCell::new(Calls::default())))
        .async_function("nextCommand", move |_| {
            let rx = rx_for_mod.clone();
            Ok(async move {
                match rx.recv().await {
                    Ok(cmd) => Ok(cmd.into()),
                    Err(_) => std::future::pending().await,
                }
            })
        })
        .async_function("exec", move |_| {
            let diff = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,4 @@\n line1\n-oldLine\n+newLineA\n+newLineB\n line3\n";
            Ok(async move {
                Ok(to_host(&json!({"code": 0, "stdout": diff, "stderr": ""})))
            })
        });
    herdr_shell::policy::set_default(Policy::new().with_host_module(herdr).unwrap());

    let window = cx.add_window(|_, _| Empty);
    let mut visual = gpui::VisualTestContext::from_window(window.into(), cx);
    let diff_view = visual.update(|window, cx| {
        let root = runtime.try_load(staged.0.clone(), window, cx).unwrap();
        let view: gpui::Entity<herdr_shell::ScriptView> = root.read(cx).content().clone().downcast().unwrap();
        window.replace_root(cx, |_, _| RootedView(root));
        view
    });
    visual.run_until_parked();

    let draw = |visual: &mut gpui::VisualTestContext| {
        visual.update(|window, cx| {
            window.draw(cx).clear(cx);
            diff_view.read(cx).snapshot().unwrap().debug_tree()
        })
    };

    // Default Split (Side-by-Side) view renders column headers, file breadcrumb, and both controls
    let split_tree = draw(&mut visual);
    assert!(split_tree.contains("Working Tree"), "{split_tree}");
    assert!(split_tree.contains("app.ts"), "{split_tree}");
    assert!(split_tree.contains("Index"), "{split_tree}");
    assert!(split_tree.contains("Split"), "{split_tree}");
    assert!(split_tree.contains("Inline"), "{split_tree}");
    assert!(split_tree.contains("Staged"), "{split_tree}");
    assert!(split_tree.contains("1/2"), "{split_tree}");

    for (cmd, expected) in [
        ("inline", "Inline"),
        ("split", "Index"),
        ("hunk-menu", "Revert Hunk"),
        ("confirm-discard", "Discard Changes"),
        ("next-file", "2/2"),
    ] {
        cmd_tx.try_send(cmd.into()).unwrap();
        visual.run_until_parked();
        let snap = draw(&mut visual);
        assert!(snap.contains(expected), "cmd={cmd} missing {expected}:\n{snap}");
    }

    visual.update(|window, _| window.remove_window());
}

#[gpui::test]
fn mod_code_revisions_share_successes_and_failures_without_poisoning_old_copies(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let root = staged.0.join("cache");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.js"), r#"
import { View, div } from 'gpui-kit';
import { version } from './part.js';
export default class Panel extends View { render() { return div().child('version:' + version); } }
"#).unwrap();
    std::fs::write(root.join("part.js"), "import { mark } from 'copy'; mark(); export const version = 1;").unwrap();
    let marks = Rc::new(Cell::new(0));
    let policy = || {
        let marks = marks.clone();
        Policy::new().with_host_module(HostModule::new("copy").function("mark", move |_| {
            marks.set(marks.get() + 1); Ok(HostValue::Null)
        })).unwrap()
    };
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    window.update(cx, |_, window, cx| {
        let mut old = DescriptionSession::load(runtime.clone(), &root, policy(), window, cx).unwrap();
        for version in [2, 3] {
            std::fs::write(root.join("part.js"), format!("import {{ mark }} from 'copy'; mark(); export const version = {version};{}", " ".repeat(version))).unwrap();
            for _ in 0..20 {
                let mut new = DescriptionSession::load(runtime.clone(), &root, policy(), window, cx).unwrap();
                assert!(new.describe(window, cx).unwrap().contains(&format!("version:{version}")));
            }
        }
        assert_eq!(marks.get(), 3);
        std::fs::write(root.join("part.js"), "import { mark } from 'copy'; mark(); throw Error('broken save'); export const version = 4;").unwrap();
        for _ in 0..20 {
            assert!(DescriptionSession::load(runtime.clone(), &root, policy(), window, cx).is_err());
        }
        assert_eq!(marks.get(), 4, "a failed revision evaluates once, not on every open");
        assert!(old.describe(window, cx).unwrap().contains("version:1"));
        std::fs::write(root.join("part.js"), "import { mark } from 'copy'; mark(); export const version = 5;").unwrap();
        let mut fixed = DescriptionSession::load(runtime.clone(), &root, policy(), window, cx).unwrap();
        assert!(fixed.describe(window, cx).unwrap().contains("version:5"));
        assert_eq!(marks.get(), 5);
        assert!(DescriptionSession::load(runtime.clone(), &root, Policy::new(), window, cx).is_err(),
            "an ungranted host module must not reuse another policy's linked class");
    }).unwrap();
    window.update(cx, |_, window, _| window.remove_window()).unwrap();
    cx.run_until_parked();
}

#[gpui::test]
fn mod_host_imports_keep_sync_async_and_missing_export_surfaces_distinct(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let root = staged.0.join("cache");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.js"), r#"
import { View, div } from 'gpui-kit';
import { value } from 'copy';
export default class Panel extends View {
  init() { this.kind = typeof value(); }
  render() { return div().child('kind:' + this.kind); }
}
"#).unwrap();
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    window.update(cx, |_, window, cx| {
        let sync = HostModule::new("copy").function("value", |_| Ok(HostValue::Number(1.0)));
        let mut a = DescriptionSession::load(runtime.clone(), &root, Policy::new().with_host_module(sync).unwrap(), window, cx).unwrap();
        assert!(a.describe(window, cx).unwrap().contains("kind:number"));
        let asynchronous = HostModule::new("copy").async_function("value", |_| Ok(std::future::ready(Ok(HostValue::Null))));
        let mut b = DescriptionSession::load(runtime.clone(), &root, Policy::new().with_host_module(asynchronous).unwrap(), window, cx).unwrap();
        assert!(b.describe(window, cx).unwrap().contains("kind:object"));
        let missing = HostModule::new("copy").function("other", |_| Ok(HostValue::Null));
        assert!(DescriptionSession::load(runtime.clone(), &root, Policy::new().with_host_module(missing).unwrap(), window, cx).is_err());
        assert!(a.describe(window, cx).unwrap().contains("kind:number"));
    }).unwrap();
    window.update(cx, |_, window, _| window.remove_window()).unwrap();
    cx.run_until_parked();
}

struct Empty;
impl gpui::Render for Empty {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
        gpui::div()
    }
}

fn describe(
    cx: &mut TestAppContext,
    staged: &Staged,
    entry: &str,
    populated: bool,
    props: Value,
    update: Value,
    setup: Option<&str>,
) -> anyhow::Result<String> {
    describe_with_values(cx, staged, entry, fixture(populated, props, update), setup)
}

fn describe_with_values(
    cx: &mut TestAppContext,
    staged: &Staged,
    entry: &str,
    mut values: BTreeMap<String, Value>,
    setup: Option<&str>,
) -> anyhow::Result<String> {
    if entry == "frame/settings" {
        values.insert("unavailableLayoutOptions".into(), json!({}));
    }
    // `sharedState` seeds the shared store a mod reads (`shared(key)`).
    let seeded = values.remove("sharedState");
    let calls = Rc::new(RefCell::new(Calls::default()));
    if let Some(shared) = seeded {
        for (key, value) in shared.as_object().cloned().unwrap_or_default() {
            calls.borrow_mut().shared.insert(key, value);
        }
    }
    static NEXT_STORE: AtomicU64 = AtomicU64::new(0);
    let policy = Policy::new()
        .with_storage_path(staged.0.join(format!("store-{}.json", NEXT_STORE.fetch_add(1, Ordering::Relaxed))))
        .with_capabilities(Capabilities::new().storage(true).read_roots([staged.0.clone()]))
        .with_host_module(module(values, calls.clone()))?;
    let runtime = ShellRuntime::new_isolated()?;
    let root = setup.map(|s| staged.wrapper(entry, s)).unwrap_or_else(|| staged.0.join(entry));
    let window = cx.add_window(|_, _| Empty);
    let result = window.update(cx, |_, window, cx| {
        let mut session = DescriptionSession::load(runtime, root, policy, window, cx)?;
        let first = session.describe(window, cx)?;
        let second = session.describe(window, cx)?;
        assert!(!first.is_empty() && !second.is_empty(), "empty description: {entry}");
        Ok(second)
    })?;
    window.update(cx, |_, window, _| window.remove_window())?;
    // localStorage writes land on the executor: let them finish while the
    // staged folder is still there, or they recreate it after its drop.
    cx.run_until_parked();
    assert!(calls.borrow().unexpected.is_empty(), "{entry}: {:?}", calls.borrow().unexpected);
    result
}

fn props() -> Value {
    json!({"overlay":"o1","pane":"p1","terminal":"t1","space":"s1","tab":"pane","target":{"pane":"p1","terminal":"t1","id":"s1","space":"s1"},"title":"Fixture","value":"Name","message":"A prefilled message","command":{"name":"space.rename","args":{"id":"s1"}},"notification":{"title":"Finished","body":"Build done","action":{"name":"app.help"}},"action":"new"})
}

#[gpui::test]
fn shipped_initial_descriptions(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let start = Instant::now();
    let staged = Staged::new();
    let entries = staged.entries();
    let mut count = 0;
    for entry in &entries {
        for populated in [false, true] {
            let mut values = fixture(populated, props(), updates("current", "current"));
            if matches!(entry.as_str(), "mods/sheet-side" | "mods/sheet-tabs") {
                values.insert("checking".into(), json!(true));
            }
            describe_with_values(cx, &staged, entry, values, None)
                .unwrap_or_else(|e| panic!("{entry}/{}: {e:#}", if populated { "populated" } else { "empty" }));
            count += 1;
        }
    }
    eprintln!(
        "{count} initial-description cases ({} entries, each twice): {:?}",
        entries.len(),
        start.elapsed()
    );
}

#[gpui::test]
fn herdr_sidebar_renders_its_lists_and_menus(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (props, expected) in [
        (json!({"part":"spaces"}), "Spaces"),
        (json!({"part":"agents"}), "Agents"),
        (json!({"part":"top"}), "Search"),
        (json!({"part":"foot"}), "This computer"),
        (json!({"menu":"machines"}), "Manage machines"),
        (json!({"menu":"space","space":"s1"}), "Color"),
        (json!({"dialog":"new-space"}), "New space"),
        (json!({"dialog":"new-agent"}), "新建 Agent"),
    ] {
        let mut values = fixture(true, props, updates("current", "current"));
        values.insert("checking".into(), json!(true));
        let tree = describe_with_values(cx, &staged, "mods/sheet-side", values, None).unwrap();
        assert!(tree.contains(expected), "{tree}");
    }
}

#[gpui::test]
fn chat_shows_a_sent_turn_as_working_in_the_agents_list_before_the_agent_reports(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let idle = |values: &mut BTreeMap<String, Value>| {
        values.insert("checking".into(), json!(true));
        for key in ["agents", "terminals"] {
            for entry in values.get_mut(key).unwrap().as_array_mut().unwrap() { entry["status"] = json!("idle"); }
        }
    };
    // An idle agent draws no spinner...
    let mut plain = fixture(true, json!({"part":"agents"}), updates("current", "current"));
    idle(&mut plain);
    let tree = describe_with_values(cx, &staged, "mods/sheet-side", plain, None).unwrap();
    assert!(!tree.contains("spin"), "idle rows stay still: {tree}");
    // ...until Chat reports a turn it just sent (`chat.working`, keyed by address).
    let mut hinted = fixture(true, json!({"part":"agents"}), updates("current", "current"));
    idle(&mut hinted);
    hinted.insert("sharedState".into(), json!({"chat.working": {"t1": 1}}));
    let tree = describe_with_values(cx, &staged, "mods/sheet-side", hinted, None).unwrap();
    assert!(tree.contains("spin"), "the hint spins the row: {tree}");
}

#[gpui::test]
fn sheet_side_docks_idle_agents_at_bottom_when_toggle_enabled(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();

    let mut values = fixture(true, json!({"part":"agents"}), updates("current", "current"));
    values.insert("checking".into(), json!(true));
    values.get_mut("agents").unwrap()[0]["status"] = json!("working");
    values.get_mut("agents").unwrap()[1]["status"] = json!("idle");

    // Off by default: no bottom dock.
    let plain = describe_with_values(cx, &staged, "mods/sheet-side", values.clone(), None).unwrap();
    assert!(!plain.contains("sheet-agents-idle-dock"), "{plain}");

    // Enabled via layoutOptions().dock_idle: Idle docks at the bottom and expands to show ALL
    // idle agents using available vertical space (no artificial 220px cap; scrolls only on overflow).
    let mut docked_vals = values.clone();
    docked_vals.insert("layoutOptions".into(), json!({"dock_idle": true}));
    let docked = describe_with_values(
        cx, &staged, "mods/sheet-side", docked_vals,
        Some("this.agents.idleOpen = true;"),
    ).unwrap();
    assert!(docked.contains("sheet-agents-idle-dock"), "{docked}");
    assert!(docked.contains("sheet-agents-idle-list"), "{docked}");
    assert!(!docked.contains(".max_h[Number(220.0)]"), "docked Idle must not cap at 220px: {docked}");
    assert!(docked.find("sheet-agents").unwrap() < docked.find("sheet-agents-idle-dock").unwrap(), "{docked}");
    assert!(docked.find("agent-section-status-working").unwrap() < docked.find("sheet-agents-idle-dock").unwrap(), "{docked}");
    assert!(docked.find("sheet-agents-idle-dock").unwrap() < docked.find("agent-section-status-idle").unwrap(), "{docked}");

    // Real VisualTestContext layout check: 1 Done agent + 6 Idle agents in a 700px sidebar ->
    // #sheet-agents-idle-dock must expand to full ~286px (showing all 6 rows, NOT clipped or capped!).
    let mut geom_agents = vec![json!({
        "address": "t-done", "pane": "p-done", "space": "s1", "space_name": "safe", "tab": "tb-done",
        "tab_index": 1, "tab_name": "done", "status": "done", "program": {"key": "claude", "name": "Claude", "agent": true},
        "title": "Done task", "seq": 10, "pinned": false, "focused": false, "labels": {}
    })];
    let mut geom_panes = vec![json!({"pane": "p-done", "tab": "tb-done", "terminal": "t-done", "cwd": "/repo", "title": "Done task", "program": {"key": "claude", "name": "Claude", "agent": true}, "labels": {}})];
    let mut geom_terms = vec![json!({"address": "t-done", "state": "live", "status": "done", "labels": {}})];
    for i in 1..=6 {
        geom_agents.push(json!({
            "address": format!("t-i{i}"), "pane": format!("p-i{i}"), "space": "s1", "space_name": "app",
            "tab": format!("tb-i{i}"), "tab_index": i + 1, "tab_name": format!("idle-{i}"), "status": "idle",
            "program": {"key": "claude", "name": "Claude", "agent": true}, "title": format!("Idle {i}"),
            "seq": i, "pinned": false, "focused": false, "labels": {}
        }));
        geom_panes.push(json!({"pane": format!("p-i{i}"), "tab": format!("tb-i{i}"), "terminal": format!("t-i{i}"), "cwd": "/repo", "title": format!("Idle {i}"), "program": {"key": "claude", "name": "Claude", "agent": true}, "labels": {}}));
        geom_terms.push(json!({"address": format!("t-i{i}"), "state": "live", "status": "idle", "labels": {}}));
    }
    let staged_geom = Staged::new();
    std::fs::write(staged_geom.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import SheetSide from "./mods/sheet-side/main.js";
export default class extends View {
  init(p, cx) {
    this.side = new SheetSide();
    this.side.init(p, cx);
    this.side.agents.idleOpen = true;
    this.dockH = 0;
    this.listH = 0;
  }
  render(cx) {
    const rendered = this.side.render(cx);
    // Wrap in exact 280x700 sidebar box and also measure the idle dock via a sibling probe
    return v_flex().w(280).h(700).child(rendered);
  }
}
"#).unwrap();
    let mut gvals = fixture(true, json!({"part":"agents"}), updates("current", "current"));
    gvals.insert("checking".into(), json!(true));
    gvals.insert("layoutOptions".into(), json!({"dock_idle": true}));
    gvals.insert("agents".into(), Value::Array(geom_agents));
    gvals.insert("panes".into(), Value::Array(geom_panes));
    gvals.insert("terminals".into(), Value::Array(geom_terms));
    let calls = Rc::new(RefCell::new(Calls::default()));
    let policy = Policy::new()
        .with_storage_path(staged_geom.0.join("store.json"))
        .with_capabilities(capabilities_at(staged_geom.0.clone(), staged_geom.0.clone(), false))
        .with_host_module(module(gvals, calls.clone())).unwrap();
    herdr_shell::policy::set_default(policy);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&staged_geom.0, window, cx).unwrap()));
    let mut vctx = gpui::VisualTestContext::from_window(window.into(), cx);
    vctx.update(|window, cx| window.draw(cx).clear(cx));
    // In a 700px sidebar with 1 Done + 6 Idle rows (each 42px), Idle 6 sits at ~y=414..696:
    // clicking near the top idle row (y=460) and the bottom 6th idle row (y=675) must hit DIFFERENT idle panes!
    vctx.simulate_click(gpui::point(gpui::px(120.), gpui::px(460.)), gpui::Modifiers::default());
    vctx.simulate_click(gpui::point(gpui::px(120.), gpui::px(675.)), gpui::Modifiers::default());
    vctx.update(|window, cx| window.draw(cx).clear(cx));
    let focused_panes: Vec<String> = calls.borrow().effects.iter()
        .filter(|(name, args)| name == "run" && args.first().and_then(|v| v.as_str()) == Some("pane.focus"))
        .filter_map(|(_, args)| args.get(1).and_then(|v| v.get("pane")).and_then(|v| v.as_str()).map(String::from))
        .collect();
    assert_eq!(focused_panes.len(), 2, "expected both top and bottom idle rows to be visible & clickable inside 700px sidebar, got {focused_panes:?}");
    assert_ne!(focused_panes[0], focused_panes[1], "expected distinct top & 6th idle rows, got {focused_panes:?}");

    // Settings > Look separates custom switches (hide_spaces, dock_idle) into their own Custom section.
    let mut look_vals = fixture(true, json!({"section": "look"}), updates("current", "current"));
    look_vals.insert("checking".into(), json!(true));
    let main_layout: Value = serde_json::from_str(include_str!("../../defaults/layouts/main.json")).unwrap();
    look_vals.insert("layout".into(), main_layout);
    let look_tree = describe_with_values(cx, &staged, "frame/settings", look_vals, None).unwrap();
    assert!(look_tree.contains("st-custom-section") && look_tree.contains("Custom"), "{look_tree}");
    let custom_pos = look_tree.find("st-custom-section").unwrap();
    let other_pos = look_tree.find("Other layouts").unwrap();
    assert!(custom_pos < other_pos, "Custom should sit between Layout and Other layouts: {look_tree}");
    let custom_slice = &look_tree[custom_pos..other_pos];
    assert!(custom_slice.contains("st-opt-hide_spaces") && custom_slice.contains("st-opt-dock_idle"), "{custom_slice}");
    assert!(!custom_slice.contains("st-opt-pane_gaps"), "built-in options must stay in Layout: {custom_slice}");

    // Sort menu exposes the quick toggle (`sort-dock-idle`).
    let mut menu_vals = fixture(true, json!({"sortMenu": true}), updates("current", "current"));
    menu_vals.insert("checking".into(), json!(true));
    menu_vals.insert("sharedState".into(), json!({"agents.dockIdle": true}));
    let menu_tree = describe_with_values(cx, &staged, "mods/agents", menu_vals, None).unwrap();
    assert!(menu_tree.contains("sort-dock-idle") && menu_tree.contains("Dock Idle at bottom"), "{menu_tree}");
}

#[gpui::test]
fn agents_only_sidebar_keeps_new_agent_available_on_macos(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (width, fullscreen, show_search) in [(268, false, true), (268, true, false), (76, false, false)] {
        let mut values = fixture(true, json!({"part":"agents"}), updates("current", "current"));
        values.insert("checking".into(), json!(true));
        values.insert("layoutOptions".into(), json!({"hide_spaces":true}));
        values.insert("window".into(), json!({"platform":"macos","fullscreen":fullscreen}));
        values.get_mut("layout").unwrap()["children"][0]["size"]["px"] = json!(width);
        let tree = describe_with_values(cx, &staged, "mods/sheet-side", values, None).unwrap();
        assert!(tree.contains("sheet-agents"), "{tree}");
        assert!(!tree.contains("sheet-agents-toggle"), "{tree}");
        assert_eq!(tree.contains("sheet-new-agent"), show_search, "{tree}");
    }
}

#[gpui::test]
fn new_agent_model_list_contains_scroll_only_when_it_overflows(cx: &mut TestAppContext) {
    use gpui::{ScrollDelta, ScrollEvent, VisualTestContext, point, px};

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { theme } from "herdr";
import { NewAgentDialog } from "./mods/sheet-side/new-agent.js";
export default class extends View {
  init(props, cx) {
    this.dialog = new NewAgentDialog(props, cx);
    this.dialog.claudeByMachine[""] = { models: Array.from({ length: 30 }, (_, i) => ({ model: `model-${i}`, label: `Model ${i}` })) };
  }
  render() {
    const d = this.dialog;
    const t = theme();
    return v_flex().w(400)
      .child(v_flex().id("outer").h(320).overflow_y_scrollbar().track_scroll(d.bodyScroll)
        .child(d.renderModelPanel(t, { key: "claude", name: "Claude" }))
        .child(v_flex().h(600).flex_none()))
      .child(div().id("filter").h(24).on_click((_e, cx) => {
        d.modelFilter = "model-29";
        cx.notify();
      }).child(`offsets ${d.modelScroll.offset().y} ${d.bodyScroll.offset().y}`));
  }
}
"#).unwrap();
    let mut values = fixture(false, Value::Null, updates("current", "current"));
    values.insert("checking".into(), json!(true));
    let policy = Policy::new().with_host_module(module(values, Default::default())).unwrap();
    herdr_shell::policy::set_default(policy);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&staged.0, window, cx).unwrap()));
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let view: gpui::Entity<herdr_shell::ScriptView> = window.root(&mut context).unwrap()
        .read_with(&context, |root, cx| root.0.read(cx).content().clone().downcast().unwrap());
    let scroll = |context: &mut VisualTestContext, y, delta, expected| {
        context.simulate_event(ScrollEvent {
            position: point(px(150.), px(y)),
            delta: ScrollDelta::Pixels(point(px(0.), px(delta))),
            ..Default::default()
        });
        context.update(|window, cx| window.draw(cx).clear(cx));
        // The script reads the offsets on render; give native layout a frame to clamp them first.
        context.update(|_, cx| view.update(cx, |view, cx| {
            view.invalidate();
            cx.notify();
        }));
        let tree = context.update(|window, cx| {
            window.draw(cx).clear(cx);
            view.read(cx).snapshot().unwrap().debug_tree()
        });
        let report = tree.lines().find(|line| line.contains("offsets ")).unwrap();
        assert!(report.contains(expected), "at y={y}, delta={delta}: expected {expected}, got {report}");
    };
    context.update(|window, cx| window.draw(cx).clear(cx));
    scroll(&mut context, 165., -36., "offsets 36 0");
    scroll(&mut context, 165., 36., "offsets 0 0");
    scroll(&mut context, 300., -36., "offsets 0 36"); // Outside the model list.
    scroll(&mut context, 165., 36., "offsets 0 36"); // At the top of the model list, with the body already scrolled.
    context.simulate_click(point(px(150.), px(330.)), gpui::Modifiers::default());
    context.update(|window, cx| window.draw(cx).clear(cx));
    scroll(&mut context, 165., -36., "offsets 0 72"); // Filtered to one model; the outer body scrolls.
}

#[gpui::test]
fn new_agent_prompt_composer_contains_scroll_without_scrolling_outer_body(cx: &mut TestAppContext) {
    use gpui::{ScrollDelta, ScrollEvent, VisualTestContext, point, px};

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { theme } from "herdr";
import { NewAgentDialog } from "./mods/sheet-side/new-agent.js";
export default class extends View {
  init(props, cx) {
    this.dialog = new NewAgentDialog(props, cx);
    this.dialog.prompt = Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join("\n");
    this.dialog.promptInput.set_value(this.dialog.prompt);
  }
  render() {
    return v_flex().w(520).h(340)
      .child(v_flex().flex_1().min_h(0).child(this.dialog.render(theme())))
      .child(div().id("probe").h(20).child(`body ${this.dialog.bodyScroll.offset().y}`));
  }
}
"#).unwrap();
    let mut values = fixture(false, Value::Null, updates("current", "current"));
    values.insert("checking".into(), json!(true));
    let policy = Policy::new().with_host_module(module(values, Default::default())).unwrap();
    herdr_shell::policy::set_default(policy);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&staged.0, window, cx).unwrap()));
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let view: gpui::Entity<herdr_shell::ScriptView> = window.root(&mut context).unwrap()
        .read_with(&context, |root, cx| root.0.read(cx).content().clone().downcast().unwrap());

    let scroll = |context: &mut VisualTestContext, y, delta| -> f32 {
        context.simulate_event(ScrollEvent {
            position: point(px(200.), px(y)),
            delta: ScrollDelta::Pixels(point(px(0.), px(delta))),
            ..Default::default()
        });
        context.update(|window, cx| window.draw(cx).clear(cx));
        context.update(|_, cx| view.update(cx, |view, cx| {
            view.invalidate();
            cx.notify();
        }));
        let tree = context.update(|window, cx| {
            window.draw(cx).clear(cx);
            view.read(cx).snapshot().unwrap().debug_tree()
        });
        let line = tree.lines().find(|l| l.contains("body ")).unwrap();
        line.split("body ").nth(1).unwrap().trim().trim_end_matches('"').parse::<f32>().unwrap()
    };

    context.update(|window, cx| window.draw(cx).clear(cx));
    // Scroll repeatedly downward inside the prompt composer past its bottom -> outer body must stay at 0.
    for _ in 0..8 {
        assert_eq!(scroll(&mut context, 115., -120.), 0.0);
    }
    // Scrolling back upward past the top of the prompt composer also keeps outer body at 0.
    assert_eq!(scroll(&mut context, 115., 120.), 0.0);
    // Scrolling outside the prompt composer (lower in `#na-body`) scrolls the outer body normally.
    let after_outer = scroll(&mut context, 240., -60.);
    assert!(after_outer > 0.0, "expected outer body to scroll outside composer, got {after_outer}");
    // With outer body already scrolled, scrolling inside the composer still does not move `#na-body`.
    assert_eq!(scroll(&mut context, 115., -120.), after_outer);
    assert_eq!(scroll(&mut context, 115., 120.), after_outer);
}

#[gpui::test]
fn chat_raw_blocked_prompt_uses_live_terminal_bar_controls(cx: &mut TestAppContext) {
    use gpui::{VisualTestContext, point, px};

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { theme } from "herdr";
import Chat from "./mods/chat/main.js";
export default class extends View {
  init(props, cx) {
    this.chat = new Chat();
    this.chat.init(props, cx);
    this.clicked = [];
    this.chat.toggleChatTerminal = () => { this.clicked.push("toggle-drawer"); };
    this.chat.openFullTerminal = () => { this.clicked.push("full-terminal"); };
    const sync = this.chat.ensureTermSync("t1");
    sync.hasLoaded = true;
    sync.rawScreen = Array.from({ length: 30 }, (_, i) => `Custom TUI line ${i + 1} with lots of text`).join("\n");
  }
  render(cx) {
    const t = theme();
    const ctx = this.chat.currentContext();
    const prompt = this.chat.activeTerminalPrompt(ctx, { address: "t1", state: "live", status: "blocked" });
    return v_flex().w(680).h(120).p(12)
      .child(this.chat.renderTerminalPromptDock(t, ctx, prompt))
      .child(div().id("click-probe").h(20).child(`clicked:${this.clicked.join(",")}`));
  }
}
"#).unwrap();
    let mut values = fixture(true, Value::Null, updates("current", "current"));
    values.insert("checking".into(), json!(true));
    values.insert("layout".into(), json!({
        "id": "work-mode",
        "type": "stack",
        "active": "chat",
        "children": [
            {
                "id": "chat",
                "type": "column",
                "children": [
                    { "id": "chat-view", "type": "block", "content": { "mod": "chat" } },
                    { "id": "chat-terminal", "type": "block", "hidden": true, "content": { "tab": "active" } }
                ]
            },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    }));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "blocked", "report": {"app": "claude-code"}
    }]));
    let policy = Policy::new().with_host_module(module(values, Default::default())).unwrap();
    herdr_shell::policy::set_default(policy);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&staged.0, window, cx).unwrap()));
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let view: gpui::Entity<herdr_shell::ScriptView> = window.root(&mut context).unwrap()
        .read_with(&context, |root, cx| root.0.read(cx).content().clone().downcast().unwrap());

    context.update(|window, cx| window.draw(cx).clear(cx));

    // Single-row banner at outer p(12), h~40 => y~32; Show terminal (~x=485) and Full terminal (~x=585).
    for x in [485., 585.] {
        context.simulate_click(point(px(x), px(32.)), gpui::Modifiers::default());
        context.update(|window, cx| window.draw(cx).clear(cx));
    }
    context.update(|_, cx| view.update(cx, |view, cx| { view.invalidate(); cx.notify(); }));
    let tree = context.update(|window, cx| {
        window.draw(cx).clear(cx);
        view.read(cx).snapshot().unwrap().debug_tree()
    });
    let probe = tree.lines().find(|l| l.contains("clicked:")).unwrap();
    assert!(probe.contains("toggle-drawer") && probe.contains("full-terminal"), "expected Show terminal and Full terminal clicks to land, got {probe}");
}

/// A mod's localStorage write lands on the executor; one that lands after the
/// staged folder's drop recreates it, and the folder outlives the test.
#[gpui::test]
fn a_described_mod_leaves_no_folder_behind(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let path = staged.0.clone();
    describe(cx, &staged, "mods/agents", true, props(), updates("current", "current"), None).unwrap();
    drop(staged);
    cx.run_until_parked();
    assert!(!path.exists(), "left behind: {:?}", std::fs::read_dir(&path).map(|d| d.flatten().map(|e| e.file_name()).collect::<Vec<_>>()));
}

#[gpui::test]
fn brand_leaves_room_for_macos_traffic_lights_only_outside_full_screen(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (fullscreen, inset) in [(false, true), (true, false)] {
        let mut values = fixture(true, props(), updates("current", "current"));
        values.insert("window".into(), json!({"platform":"macos","titlebar":"none","fullscreen":fullscreen,"buttons":false}));
        let tree = describe_with_values(cx, &staged, "mods/workspace-chrome", values, None).unwrap();
        let root = tree.lines().next().unwrap();
        assert_eq!(root.contains(".pl[Number(76.0)]"), inset, "fullscreen={fullscreen}: {tree}");
    }
}

#[gpui::test]
fn tabs_leave_room_for_macos_traffic_lights(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (platform, titlebar, fullscreen, width, lights, zoom, expected) in [
        ("macos", "none", false, 44, true, 1.0, 32),
        ("macos", "none", false, 44, true, 0.5, 108),
        ("macos", "none", false, 44, true, 2.0, 10),
        ("macos", "none", false, 60, true, 1.0, 16),
        ("macos", "none", false, 76, true, 1.0, 10),
        ("macos", "none", false, 268, true, 1.0, 10),
        ("macos", "none", true, 44, true, 1.0, 10),
        ("macos", "system", false, 44, true, 1.0, 10),
        ("macos", "none", false, 44, false, 1.0, 10),
        ("linux", "none", false, 44, true, 1.0, 10),
        ("windows", "none", false, 44, true, 1.0, 10),
    ] {
        let mut values = fixture(true, props(), updates("current", "current"));
        values.insert("window".into(), json!({"platform":platform,"titlebar":titlebar,"fullscreen":fullscreen,"buttons":false}));
        values.get_mut("settings").unwrap()["zoom"] = json!(zoom);
        let layout = values.get_mut("layout").unwrap();
        layout["children"][0]["size"]["px"] = json!(width);
        if !lights {
            layout.as_object_mut().unwrap().remove("traffic_lights");
        }
        let tree = describe_with_values(cx, &staged, "mods/tabs", values, None).unwrap();
        let root = tree.lines().next().unwrap();
        assert!(root.contains(&format!(".pl[Number({expected}.0)]")), "{platform}/{titlebar}/{fullscreen}/{width}/{lights}: {tree}");
        assert!(tree.contains("tab-tab1"), "first tab must remain visible: {tree}");
    }
}

#[gpui::test]
fn herdr_tabs_keep_window_controls_and_the_active_tab_in_narrow_windows(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for platform in ["linux", "windows"] {
        for (width, sidebar, panels) in [(640, 268, true), (530, 268, false), (420, 268, false), (420, 44, true)] {
            let mut values = fixture(true, props(), updates("current", "current"));
            values.insert("checking".into(), json!(true));
            values.insert("window".into(), json!({"platform":platform,"buttons":true,"maximized":true}));
            values.get_mut("settings").unwrap()["zoom"] = json!(1.6);
            values.get_mut("layout").unwrap()["children"][0]["size"]["px"] = json!(sidebar);
            let setup = format!("this.rowWidth = {} * 1.6;", width - sidebar);
            let tree = describe_with_values(cx, &staged, "mods/sheet-tabs", values, Some(&setup)).unwrap();
            for visible in ["tab-tab1", "tab-new", "win-min.svg", "win-restore.svg", "win-close.svg"] {
                assert!(tree.contains(visible), "{platform}, {width}, {sidebar}: {tree}");
            }
            assert_eq!(tree.contains("mods/files/file.svg"), panels, "{tree}");
            assert_eq!(tree.contains("mods/changes/changes.svg"), panels, "{tree}");
        }
    }
}

#[gpui::test]
fn herdr_tabs_clear_the_native_traffic_lights_on_a_rail(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (fullscreen, sidebar, inset) in [(false, 44, 32), (false, 268, 11), (true, 44, 11)] {
        let mut values = fixture(true, props(), updates("current", "current"));
        values.insert("checking".into(), json!(true));
        values.insert("window".into(), json!({"platform":"macos","titlebar":"none","fullscreen":fullscreen,"buttons":false}));
        values.get_mut("layout").unwrap()["children"][0]["size"]["px"] = json!(sidebar);
        let tree = describe_with_values(cx, &staged, "mods/sheet-tabs", values, None).unwrap();
        assert!(tree.lines().next().unwrap().contains(&format!(".pl[Number({inset}.0)]")), "{tree}");
        assert!(!tree.contains("mods/tabs/win-"), "{tree}");
    }
}

#[gpui::test]
fn windows_tab_buttons_use_matching_vector_icons(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for platform in ["windows", "linux"] {
        for maximized in [false, true] {
            let mut values = fixture(true, props(), updates("current", "current"));
            values.insert("window".into(), json!({"platform":platform,"buttons":true,"maximized":maximized}));
            let tree = describe_with_values(cx, &staged, "mods/tabs", values, None).unwrap();
            if platform == "windows" {
                for icon in ["win-min.svg", if maximized { "win-restore.svg" } else { "win-max.svg" }, "win-close.svg"] {
                    assert!(tree.contains(icon), "missing {icon}: {tree}");
                }
            } else {
                assert!(!tree.contains("mods/tabs/win-"), "{tree}");
                assert!(tree.contains("mods/pane/close.svg"), "{tree}");
            }
        }
    }
}

#[gpui::test]
fn font_pickers_contain_scroll_on_the_wrapper(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for which in ["font", "ui_font"] {
        let mut p = props();
        p["section"] = json!("look");
        let tree = describe(
            cx, &staged, "frame/settings", true, p, updates("current", "current"),
            Some(&format!("this.picking = '{which}';")),
        ).unwrap();
        let scroll = tree.lines().find(|line| line.contains(&format!("st-fl-{which}"))).unwrap();
        assert!(scroll.contains("overflow_y_scrollbar"), "{tree}");
        assert!(!scroll.contains("on_scroll_wheel"), "the native scroller must receive the event: {tree}");
        assert_eq!(tree.matches("on_scroll_wheel").count(), 1, "the wrapper must stop scroll chaining: {tree}");
    }
}

struct RootedView(gpui::Entity<herdr_shell::ShellRoot>);
impl gpui::Render for RootedView {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
        self.0.clone()
    }
}

#[gpui::test]
fn a_mod_hears_a_pinch_only_over_its_element(cx: &mut TestAppContext) {
    use gpui::{Modifiers, PinchEvent, TouchPhase, VisualTestContext, point, px};

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
export default class Demo extends View {
  init() { this.log = []; }
  render() {
    return v_flex().w(300).h(200)
      .child(div().w(100).h(50).on_pinch((event, cx) => {
        this.log.push(`${event.delta}:${event.touch_phase}:${event.local_position.x}:${event.modifiers.platform}`);
        cx.notify();
      }))
      .child(div().child(`log=${this.log.join(" ")}`));
  }
}
"#).unwrap();
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| {
        RootedView(runtime.try_load(&staged.0, window, cx).unwrap())
    });
    let mut context = VisualTestContext::from_window(window.into(), cx);
    context.update(|window, cx| window.draw(cx).clear(cx));
    let view: gpui::Entity<herdr_shell::ScriptView> = window
        .root(&mut context)
        .unwrap()
        .read_with(&context, |root, cx| root.0.read(cx).content().clone().downcast().unwrap());

    let pinch = |x: f32, delta: f32, phase: TouchPhase, platform: bool| PinchEvent {
        position: point(px(x), px(20.)),
        delta,
        modifiers: Modifiers { platform, ..Modifiers::default() },
        phase,
    };
    // A hitbox counts as hovered only once the last input is the pointer.
    context.simulate_mouse_move(point(px(20.), px(20.)), None, Modifiers::default());
    context.simulate_event(pinch(20., 0.5, TouchPhase::Moved, true));
    // Outside the element: GPUI only calls the listener on its hitbox.
    context.simulate_event(pinch(250., 0.25, TouchPhase::Moved, false));
    context.simulate_event(pinch(30., -0.25, TouchPhase::Ended, false));
    context.run_until_parked();
    context.update(|window, cx| window.draw(cx).clear(cx));

    let tree = context.update(|_, cx| {
        view.read(cx).snapshot().map(herdr_shell::RenderSnapshot::debug_tree).unwrap_or_default()
    });
    assert!(tree.contains("log=0.5:moved:20:true -0.25:ended:30:false"), "{tree}");
}

#[gpui::test]
fn a_mod_hears_mouse_back_and_forward_buttons(cx: &mut TestAppContext) {
    use gpui::{Modifiers, MouseButton, NavigationDirection, VisualTestContext, point, px};

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Popover } from "gpui-base";
export default class Demo extends View {
  init() { this.log = []; }
  render() {
    return v_flex().w(300).h(200)
      .child(
        h_flex()
          .child(
            div().id("target").w(100).h(50)
              .on_mouse_down("back", (event, cx) => {
                this.log.push(`down:${event.button}`);
                cx.notify();
              })
              .on_mouse_up("back", (event, cx) => {
                this.log.push(`up:${event.button}`);
                cx.notify();
              })
              .on_mouse_down("forward", (event, cx) => {
                this.log.push(`down:${event.button}`);
                cx.notify();
              })
              .on_mouse_up("forward", (event, cx) => {
                this.log.push(`up:${event.button}`);
                cx.notify();
              })
              .on_mouse_down_out((event, cx) => {
                this.log.push(`out:${event.button}`);
                cx.notify();
              }),
          )
          .child(
            Popover.new("nav-pop")
              .mouse_button("back")
              .on_open_change((open, cx) => {
                this.log.push(`pop:${open}`);
                cx.notify();
              })
              .trigger(div().id("pop-trigger").w(100).h(50).child("trigger"))
              .content(div().child("pop-opened")),
          ),
      )
      .child(div().child(`log=${this.log.join(" ")}`));
  }
}
"#).unwrap();
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| {
        RootedView(runtime.try_load(&staged.0, window, cx).unwrap())
    });
    let mut context = VisualTestContext::from_window(window.into(), cx);
    context.update(|window, cx| window.draw(cx).clear(cx));
    let view: gpui::Entity<herdr_shell::ScriptView> = window
        .root(&mut context)
        .unwrap()
        .read_with(&context, |root, cx| root.0.read(cx).content().clone().downcast().unwrap());

    let inside = point(px(20.), px(20.));
    let pop_trigger = point(px(140.), px(20.));
    let outside = point(px(260.), px(20.));
    let back = MouseButton::Navigate(NavigationDirection::Back);
    let forward = MouseButton::Navigate(NavigationDirection::Forward);

    context.simulate_mouse_move(inside, None, Modifiers::default());
    context.simulate_mouse_down(inside, MouseButton::Left, Modifiers::default());
    context.simulate_mouse_up(inside, MouseButton::Left, Modifiers::default());
    context.simulate_mouse_down(inside, back, Modifiers::default());
    context.simulate_mouse_up(inside, back, Modifiers::default());
    context.simulate_mouse_down(inside, forward, Modifiers::default());
    context.simulate_mouse_up(inside, forward, Modifiers::default());
    context.simulate_mouse_down(outside, back, Modifiers::default());
    context.simulate_mouse_up(outside, back, Modifiers::default());
    context.simulate_mouse_down(outside, forward, Modifiers::default());
    context.simulate_mouse_up(outside, forward, Modifiers::default());
    // Left press on a back-button popover trigger must not open it; back press opens it.
    context.simulate_mouse_down(pop_trigger, MouseButton::Left, Modifiers::default());
    context.simulate_mouse_up(pop_trigger, MouseButton::Left, Modifiers::default());
    context.simulate_mouse_down(pop_trigger, back, Modifiers::default());
    context.simulate_mouse_up(pop_trigger, back, Modifiers::default());
    context.run_until_parked();
    context.update(|window, cx| window.draw(cx).clear(cx));

    let tree = context.update(|_, cx| {
        view.read(cx).snapshot().map(herdr_shell::RenderSnapshot::debug_tree).unwrap_or_default()
    });
    assert!(
        tree.contains(
            "log=down:back up:back down:forward up:forward out:back out:forward out:left out:back pop:true"
        ),
        "expected back/forward handlers, on_mouse_down_out buttons, and back-button popover: {tree}"
    );
}

#[gpui::test]
fn a_mod_reads_a_text_view_selection_once_it_settles(cx: &mut TestAppContext) {
    use gpui::{
        Modifiers, MouseButton, MouseDownEvent, MouseUpEvent, VisualTestContext, point, px,
    };

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { TextView, v_flex } from "gpui-base";
export default class Demo extends View {
  init() { this.log = []; this.word = "**wörld**"; }
  render() {
    const view = (id, text) => div().h(40).child(TextView.markdown(id, text).selectable(true)
      .on_selection_change((s, cx) => {
        this.log.push(s ? `${s.text}:${text.slice(s.range.start, s.range.end)}:${s.position ? "at" : "-"}` : "null");
        if (s && id === "word") this.word = "replacement";
        cx.notify();
      }));
    return v_flex().w(300).h(200)
      .child(view("drag", "😀 héllo **wörld**"))
      .child(view("word", this.word))
      .child(div().child(`log=${this.log.join(" ")}`));
  }
}
"#).unwrap();
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| {
        RootedView(runtime.try_load(&staged.0, window, cx).unwrap())
    });
    let mut context = VisualTestContext::from_window(window.into(), cx);
    context.update(|window, cx| window.draw(cx).clear(cx));
    let view: gpui::Entity<herdr_shell::ScriptView> = window
        .root(&mut context)
        .unwrap()
        .read_with(&context, |root, cx| root.0.read(cx).content().clone().downcast().unwrap());
    let settle = |context: &mut VisualTestContext| {
        context.run_until_parked();
        context.update(|window, cx| window.draw(cx).clear(cx));
        context.run_until_parked();
    };
    let press = |context: &mut VisualTestContext, x: f32, y: f32, click_count: usize| {
        let position = point(px(x), px(y));
        let modifiers = Modifiers::default();
        context.simulate_event(MouseDownEvent { button: MouseButton::Left, position, modifiers, click_count, first_mouse: false });
        context.simulate_event(MouseUpEvent { button: MouseButton::Left, position, modifiers, click_count });
        settle(context);
    };

    let snapshot = |context: &VisualTestContext| {
        view.read_with(context, |view, _| {
            view.snapshot().map(herdr_shell::RenderSnapshot::debug_tree).unwrap_or_default()
        })
    };

    // A drag reports on release, with offsets into the Markdown it came from.
    context.simulate_mouse_down(point(px(1.), px(8.)), MouseButton::Left, Modifiers::default());
    context.simulate_mouse_move(point(px(290.), px(8.)), MouseButton::Left, Modifiers::default());
    settle(&mut context);
    let tree = snapshot(&context);
    assert!(tree.contains("log=\""), "{tree}");
    context.simulate_mouse_up(point(px(290.), px(8.)), MouseButton::Left, Modifiers::default());
    settle(&mut context);
    let (copy, select_all) = if cfg!(target_os = "macos") {
        ("cmd-c", "cmd-a")
    } else {
        ("ctrl-c", "ctrl-a")
    };
    let copied_text = |context: &mut VisualTestContext| {
        context.simulate_keystrokes(copy);
        context.update(|_, cx| cx.read_from_clipboard().unwrap().text().unwrap())
    };
    assert_eq!(copied_text(&mut context), "😀 héllo wörld");
    context.simulate_keystrokes(select_all);
    settle(&mut context);
    assert_eq!(copied_text(&mut context), "😀 héllo wörld");
    // Clicking away clears the selection once.
    press(&mut context, 250., 150., 1);
    press(&mut context, 250., 150., 1);
    // The double-click reports a word. The handler replaces that TextView's
    // source, which also clears its selection without a pointer event.
    press(&mut context, 5., 48., 2);
    settle(&mut context);
    let tree = snapshot(&context);
    // The source range ends at the last selected character, before the `**`.
    assert!(
        tree.contains("log=😀 héllo wörld:😀 héllo **wörld:at 😀 héllo wörld:😀 héllo **wörld**:- null wörld:wörld:at null\""),
        "{tree}"
    );
}

#[gpui::test]
fn a_mod_can_show_literal_html_in_a_markdown_text_view(cx: &mut TestAppContext) {
    use gpui::{Modifiers, MouseButton, VisualTestContext, point, px};
    use gpui_base::TextSelection;

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { TextView, v_flex } from "gpui-base";
export default class Demo extends View {
  init() { this.mode = 0; }
  render() {
    const source = 'hello <b>bold</b> <span title="*a* &amp;">text</span>\n\n<div>\n*b* &amp;\n</div>';
    const text = TextView.markdown("text", source).selectable(true);
    if (this.mode !== 2) text.raw_html(this.mode === 1);
    return v_flex().w(600)
      .child(div().h(40).child("Next").on_click((_, cx) => {
        this.mode = (this.mode + 1) % 3;
        cx.notify();
      }))
      .child(text);
  }
}
"#).unwrap();
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| {
        RootedView(runtime.try_load(&staged.0, window, cx).unwrap())
    });
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let click = |context: &mut VisualTestContext, y| {
        let position = point(px(8.), px(y));
        context.simulate_mouse_down(position, MouseButton::Left, Modifiers::default());
        context.simulate_mouse_up(position, MouseButton::Left, Modifiers::default());
    };
    let select_all = if cfg!(target_os = "macos") { "cmd-a" } else { "ctrl-a" };

    for literal in [true, false, false, true] {
        context.run_until_parked();
        context.update(|window, cx| window.draw(cx).clear(cx));
        click(&mut context, 48.);
        context.simulate_keystrokes(select_all);
        let text = context.update(|window, cx| TextSelection::selected_text(window, cx));
        if literal {
            assert!(text.contains(r#"hello <b>bold</b> <span title="*a* &amp;">text</span>"#), "{text:?}");
            assert!(text.contains("<div>\n*b* &amp;\n</div>"), "{text:?}");
        } else {
            assert!(text.contains("hello bold text"), "{text:?}");
            assert!(!text.contains("<div>"), "{text:?}");
        }
        click(&mut context, 20.);
    }
}

#[gpui::test]
fn a_mod_highlights_a_markdown_source_range(cx: &mut TestAppContext) {
    use gpui::{Modifiers, MouseButton, VisualTestContext, point, px};

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r##"
import { View, div } from "gpui-kit";
import { TextView, v_flex } from "gpui-base";
export default class Demo extends View {
  init() { this.step = 0; }
  render() {
    const match = "**café**";
    const source = `${this.step ? "😀 prefix" : "😀"} ${match} tail`;
    const start = source.indexOf(match);
    const text = TextView.markdown("text", source);
    if (this.step < 2) text.highlight_range(start, start + match.length, "#be3784");
    return v_flex().w(400)
      .child(div().h(40).child(text))
      .child(div().h(40).child("Next").on_click((_, cx) => {
        this.step++;
        cx.notify();
      }));
  }
}
"##).unwrap();
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| {
        RootedView(runtime.try_load(&staged.0, window, cx).unwrap())
    });
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let painted = |context: &mut VisualTestContext| {
        context.run_until_parked();
        context.update(|window, cx| {
            window.draw(cx).clear(cx);
            let color: gpui::Background = gpui::rgb(0xbe3784).into();
            window.painted_quads().into_iter()
                .filter_map(|quad| (quad.background == color).then_some(quad.bounds))
                .collect::<Vec<_>>()
        })
    };
    let next = |context: &mut VisualTestContext| {
        let pos = point(px(8.), px(55.));
        context.simulate_mouse_down(pos, MouseButton::Left, Modifiers::default());
        context.simulate_mouse_up(pos, MouseButton::Left, Modifiers::default());
    };

    let initial = painted(&mut context);
    let [initial] = initial.as_slice() else {
        panic!("expected a highlight for café: {initial:?}");
    };
    next(&mut context);
    let moved = painted(&mut context);
    let [moved] = moved.as_slice() else {
        panic!("expected the highlight to move with café: {moved:?}");
    };
    assert!(moved.left() > initial.left());
    let width_delta = (moved.size.width - initial.size.width).as_f32().abs();
    assert!(width_delta <= 1.0, "highlight width changed: {initial:?} → {moved:?}");
    next(&mut context);
    assert!(painted(&mut context).is_empty());
}

#[gpui::test]
fn theme_tiles_show_the_full_name_on_hover(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let long = "catppuccin-macchiato";
    let mut p = props();
    p["section"] = json!("look");
    let mut values = fixture(true, p, updates("current", "current"));
    let theme = values["theme"].clone();
    values.insert("themes".into(), json!([{ "name": long, "light": false, "colors": theme }]));
    let mut settings = values["settings"].clone();
    settings["theme_dark"] = json!(long);
    values.insert("settings".into(), settings);
    let tree = describe_with_values(cx, &staged, "frame/settings", values, None).unwrap();
    let tile = tree.lines().find(|l| l.contains(&format!("st-t-{long}"))).unwrap();
    assert!(tile.contains(":tooltip[Str(\"Catppuccin Macchiato\")]"), "the tooltip should show the full title-cased theme name: {tile}");
}

#[gpui::test]
fn confirm_dialog_background_follows_the_frame_corners(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut p = props();
    p["title"] = json!("Close space?");
    p["command"] = json!({"name": "space.close", "args": {"id": "s1"}});
    let tree = describe(cx, &staged, "mods/confirm", true, p, updates("current", "current"), None).unwrap();
    let root = tree.lines().find(|l| l.contains(":id[Str(\"confirm\")]")).unwrap();
    assert!(root.contains(".rounded[Number(8.0)]"), "the dialog background must follow the frame's corners: {root}");
}

#[gpui::test]
fn pane_header_divider_faces_the_terminal(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (position, reveal) in [("bottom", "always"), ("top", "always"), ("", "always"), ("bottom", "hover"), ("top", "hover")] {
        let mut values = fixture(true, props(), updates("current", "current"));
        values.insert("layout".into(), json!({
            "id": "root", "type": "column", "children": [
                {"id": "hidden", "type": "block", "hidden": true,
                 "content": {"tab": "active", "pane": {"header": {"position": "bottom"}}}},
                {"id": "stack", "type": "stack", "active": "shown", "children": [
                    {"id": "inactive", "type": "block",
                     "content": {"tab": "active", "pane": {"header": {"position": "bottom"}}}},
                    {"id": "shown", "type": "block",
                     "content": {"tab": "active", "pane": {"header": {"position": position, "reveal": reveal}}}}
                ]}
            ]
        }));
        if position.is_empty() {
            values.get_mut("layout").unwrap()["children"][1]["children"][1]["content"]["pane"]["header"].as_object_mut().unwrap().remove("position");
        }
        let tree = describe_with_values(cx, &staged, "mods/pane", values, None).unwrap();
        let head = tree.lines().find(|l| l.contains("pane-head-")).unwrap();
        let (edge, outside) = if position == "bottom" { ("t", "b") } else { ("b", "t") };
        assert!(head.contains(&format!(".border_{edge}[Number(1.0)]")), "{position}: {head}");
        assert!(!head.contains(&format!(".border_{outside}[")), "{position}: {head}");
    }
}

#[gpui::test]
fn pane_headers_omit_removed_task_note_goal_label(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for entry in ["mods/pane", "mods/sheet-pane"] {
        let mut values = fixture(true, props(), updates("current", "current"));
        values.get_mut("terminals").unwrap()[0]["labels"] = json!({"hctui.goal": "Fix OAuth retry"});
        let tree = describe_with_values(cx, &staged, entry, values, None).unwrap();
        assert!(!tree.contains("ph-goal-"), "{entry} should not render task note goal: {tree}");
    }
}

#[gpui::test]
fn check_materializes_retained_elements_in_a_rendered_view(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for body in [
        "v_flex().h(400).child(v_virtual_list('rows', 0, 28, (i) => 'a', () => { throw new Error('deferred rows ran'); }))",
        "v_flex().h(400).child(v_virtual_list('rows', 1, 28, (i) => 'a', () => { throw new Error('deferred rows ran'); }))",
        "div().w(100).h(50).left(10).transition('left', 200)",
        "div().w(100).h(50).transition('width', 200)",
        "div().w(100).h(50).left(10).spring('left')",
        "div().opacity(0.5).transition('opacity', 200)",
    ] {
        std::fs::write(staged.0.join("main.js"), format!(
            "import {{ View, div }} from 'gpui-kit'; import {{ v_flex, v_virtual_list }} from 'gpui-base'; export default class Demo extends View {{ render() {{ return {body}; }} }}"
        )).unwrap();
        let runtime = ShellRuntime::new_isolated().unwrap();
        let window = cx.add_window(|_, _| Empty);
        let description = window.update(cx, |_, window, cx| runtime.check(&staged.0, window, cx)).unwrap().unwrap();
        assert!(!description.is_empty(), "{body}");
        gpui::AnyWindowHandle::from(window).update(cx, |_, window, _| window.remove_window()).unwrap();
    }
}

#[gpui::test]
fn long_space_names_use_the_sidebar_width(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let name = "quarterly infrastructure cost review";
    let mut values = fixture(true, props(), updates("current", "current"));
    let spaces = values.get_mut("spaces").unwrap().as_array_mut().unwrap();
    spaces[0]["name"] = json!(name);
    // A worktree of the first space's repo, drawn nested under it.
    spaces.insert(1, json!({"id":"s3","index":2,"name":"portal rewrite","folder":"/fixture/portal","machine":null,"branch":null,"active":false,"status":"idle","tabs":[]}));
    // The remote space is on main in a repo named after it: its tail has nothing to show.
    let git = "this.git[JSON.stringify([null, '/fixture/project'])] = { name: 'herdr', branch: 'feature/rate-limiting', ahead: 0, behind: 0, repo: JSON.stringify([null, '/fixture/project/.git']), linked: false };
        this.git[JSON.stringify([null, '/fixture/portal'])] = { name: 'herdr', branch: 'portal-rewrite', ahead: 0, behind: 0, repo: JSON.stringify([null, '/fixture/project/.git']), linked: true };
        this.git[JSON.stringify(['remote', '/remote/project'])] = { name: 'remote', branch: 'main', ahead: 0, behind: 0, repo: JSON.stringify(['remote', '/remote/project/.git']), linked: false };";
    let tree = describe_with_values(cx, &staged, "mods/spaces", values, Some(git)).unwrap();
    let lines: Vec<&str> = tree.lines().collect();
    let text = lines.iter().position(|l| l.contains(&format!("text {name:?}"))).unwrap();
    let label = lines[text - 1];
    assert!(!label.contains(".max_w"), "a wider sidebar must show more of the name: {label}");
    assert!(!label.contains(".flex_shrink[Number(0.0)]"), "the name must give way when the row is full: {label}");
    assert!(label.contains(".min_w[Number(48.0)]"), "the name shrinks, but a short one stays readable: {label}");
    let tail = lines[text + 1..].iter().find(|l| l.contains(".justify_end")).unwrap();
    assert!(tail.contains(".flex_auto") && !tail.contains(".flex_1"), "the git tail must start from its text's width, so both sides give way in proportion: {tail}");
    assert!(tail.contains(".min_w[Number(48.0)]"), "the git tail shrinks, but a short one stays readable: {tail}");
    let remote = lines.iter().position(|l| l.contains("text \"Remote\"")).unwrap();
    let empty = lines[remote + 1..].iter().find(|l| l.contains(".justify_end")).unwrap();
    assert!(empty.contains(".min_w[Number(0.0)]"), "an empty git tail must not take room from the name: {empty}");
    let icon = lines.iter().find(|l| l.contains("branch.svg")).expect("the worktree space is nested");
    assert!(icon.contains(".flex_none"), "a worktree's icon keeps its size while the name gives way: {icon}");
}

#[gpui::test]
fn rebuilt_machine_offers_connect_only_for_identity_mismatch(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for (state, why, offered) in [
        ("unreachable", "a different core answers there (\"new-id\")", true),
        ("unreachable", "connection refused", false),
        ("unreachable", "a different core answers there", false),
        ("connected", "a different core answers there (\"new-id\")", false),
    ] {
        let setup = format!(
            "this.machines = [{{name:'cloud', state:{}, why:{}, target:'host'}}]; this.folded.add('cloud');",
            json!(state), json!(why)
        );
        let tree = describe(cx, &staged, "mods/spaces", false, props(), updates("current", "current"), Some(&setup)).unwrap();
        assert_eq!(tree.contains("machine-connect-cloud"), offered, "{state}/{why}: {tree}");
        assert_eq!(tree.contains("rebuilt ·"), offered, "{tree}");
        assert_eq!(tree.contains("This machine was rebuilt or replaced. Click to connect to the new one."), offered, "{tree}");
        assert!(!tree.contains("machine-reconnect-"), "reconnect belongs in the machine row: {tree}");
    }
}

#[gpui::test]
fn machine_logout_warning_tracks_current_remote_state(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for state in ["false", "true", "null", "undefined"] {
        let setup = format!("this.hosts = []; this.added = [{{name:'cloud', target:'host', keeps_running_after_logout:{state}, logout_linger_user:'-alice'}}];");
        let tree = describe(cx, &staged, "mods/machine-add", false, props(), updates("current", "current"), Some(&setup)).unwrap();
        assert_eq!(tree.contains("Agents on cloud stop when you disconnect"), state == "false", "{tree}");
        assert_eq!(tree.contains("ma-logout-copy-cloud"), state == "false", "{tree}");
        if state == "false" { assert!(tree.contains("sudo loginctl enable-linger -- -alice"), "{tree}"); }
        let setup = format!("this.machines = [{{name:'cloud', target:'host', state:'connected', keeps_running_after_logout:{state}}}];");
        let tree = describe(cx, &staged, "mods/spaces", false, props(), updates("current", "current"), Some(&setup)).unwrap();
        assert_eq!(tree.contains("machine-logout-cloud"), state == "false", "{tree}");
    }
}

#[gpui::test]
fn machine_picker_keeps_long_lists_scrollable(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let tree = describe(
        cx, &staged, "mods/machine-add", false, props(), updates("current", "current"),
        Some("this.hosts = Array.from({length: 30}, (_, i) => ({alias: `host-${i}`, aliases: []}));"),
    ).unwrap();
    let scroll = tree.lines().find(|line| line.contains("ma-hosts")).unwrap();
    assert!(scroll.contains("overflow_y_scroll") && !scroll.contains("overflow_y_scrollbar"), "{tree}");
    assert!(scroll.contains(".min_h[Number(0.0)]"), "{tree}");
    assert!(tree.contains("ma-row-host-29"), "{tree}");
    assert_eq!(tree.matches(".flex_none").count(), 60, "rows must not shrink into the viewport: {tree}");
}

#[gpui::test]
fn machine_add_needing_input_keeps_the_picker_and_shows_instructions(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let calls = Rc::new(RefCell::new(Calls::default()));
    let policy = Policy::new().with_host_module(module(fixture(false, props(), updates("current", "current")), calls.clone())).unwrap();
    let root = staged.wrapper("mods/machine-add", "this.typed = 'host'; this.add('host', cx);");
    let window = cx.add_window(|_, _| Empty);
    let mut session = window.update(cx, |_, window, cx| {
        DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), root, policy, window, cx).unwrap()
    }).unwrap();
    cx.run_until_parked();
    window.update(cx, |_, window, cx| {
        let tree = session.describe(window, cx).unwrap();
        assert!(tree.contains("machine-add"), "{tree}");
        assert!(tree.contains("ma-message-host"), "{tree}");
        assert!(tree.contains("hc machine add host"), "{tree}");
        window.remove_window();
    }).unwrap();
    let calls = calls.borrow();
    assert!(calls.unexpected.is_empty(), "{:?}", calls.unexpected);
    assert!(!calls.effects.iter().any(|(name, _)| name == "openOverlay" || name == "closeOverlay"), "the picker stays open without a setup dialog");
}

#[gpui::test]
fn sheet_side_renders_external_terminal_agents_and_takeover_dialog(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut p = props();
    p["part"] = json!("agents");
    let setup = r#"
        this.agents.externalAgents = [{
            key: "devbox:claude:0313f54a:785364",
            provider: "claude",
            machine: "devbox",
            pid: 785364,
            procStart: "18621612",
            sessionId: "0313f54a-85b3-4aef-b41f-5a6943bc799c",
            cwd: "/data00/codes/hc-android",
            title: "hc-android Moshi 移植",
            status: "idle",
            startedAt: 1796621218730,
            transcriptPath: "",
            configDir: "/root/.claude",
            flags: ["--dangerously-skip-permissions"],
            hcTerminalId: "",
            hasHerdrPane: false
        }];
    "#;
    let tree = describe(cx, &staged, "mods/sheet-side", false, p, updates("current", "current"), Some(setup)).unwrap();
    assert!(tree.contains("agent-section-external"), "{tree}");
    assert!(tree.contains("终端 Agent"), "{tree}");
    assert!(tree.contains("hc-android Moshi 移植"), "{tree}");
    assert!(tree.contains("external-agent-devbox:claude:0313f54a:785364"), "{tree}");
    assert!(tree.contains("external-stop-devbox:claude:0313f54a:785364"), "{tree}");

    // Selecting an external terminal agent renders its transcript and bottom Takeover bar in Chat.
    let mut chat_values = fixture(true, props(), updates("current", "current"));
    chat_values.insert("sharedState".into(), json!({
        "chat.externalAgent": {
            "key": "devbox:claude:0313f54a:785364",
            "provider": "claude",
            "machine": "devbox",
            "pid": 785364,
            "procStart": "18621612",
            "sessionId": "0313f54a-85b3-4aef-b41f-5a6943bc799c",
            "cwd": "/data00/codes/hc-android",
            "title": "hc-android Moshi 移植",
            "status": "idle",
            "flags": ["--dangerously-skip-permissions"]
        }
    }));
    let chat_setup = r#"
        this.externalSync.set("devbox:claude:0313f54a:785364", {
            provider: "claude",
            filePath: "/root/.claude/projects/-data00-codes-hc-android/0313f54a.jsonl",
            byteOffset: 100,
            hasLoaded: true,
            loadFailed: false,
            inFlight: false,
            lastPollAt: Date.now(),
            transcript: {
                model: "cjadk/gemini-4-neon",
                messages: [
                    { id: "u1", role: "user", text: "你好", attachments: [], at: 1700000000000 },
                    { id: "a1", role: "assistant", text: "你好！有什么可以帮你的吗？", work: [], streaming: false, at: 1700000001000 }
                ]
            }
        });
    "#;
    let chat_tree = describe_with_values(cx, &staged, "mods/chat", chat_values, Some(chat_setup)).unwrap();
    assert!(chat_tree.contains("chat-external-header"), "{chat_tree}");
    assert!(chat_tree.contains("你好！有什么可以帮你的吗？"), "{chat_tree}");
    assert!(chat_tree.contains("chat-external-takeover-bar"), "{chat_tree}");
    assert!(chat_tree.contains("chat-external-takeover"), "{chat_tree}");
    assert!(chat_tree.contains("在外部终端中的 Claude Code"), "{chat_tree}");
    assert!(chat_tree.contains("接管"), "{chat_tree}");

    // Tab bar shows the external preview tab as active and keeps Terminal gated behind takeover.
    let mut tabs_values = fixture(true, props(), updates("current", "current"));
    tabs_values.insert("sharedState".into(), json!({
        "chat.externalAgent": {
            "key": "devbox:claude:0313f54a:785364",
            "provider": "claude",
            "machine": "devbox",
            "pid": 785364,
            "sessionId": "0313f54a-85b3-4aef-b41f-5a6943bc799c",
            "cwd": "/data00/codes/hc-android",
            "title": "hc-android Moshi 移植",
            "status": "idle"
        }
    }));
    let tabs_tree = describe_with_values(cx, &staged, "mods/sheet-tabs", tabs_values, None).unwrap();
    assert!(tabs_tree.contains("tab-external-preview"), "{tabs_tree}");
    assert!(tabs_tree.contains("hc-android Moshi 移植"), "{tabs_tree}");
    assert!(tabs_tree.contains("close-external-preview"), "{tabs_tree}");

    let dialog_props = json!({
        "dialog": "takeover",
        "overlay": "ov1",
        "agent": {
            "key": "devbox:claude:0313f54a:785364",
            "provider": "claude",
            "machine": "devbox",
            "pid": 785364,
            "procStart": "18621612",
            "sessionId": "0313f54a-85b3-4aef-b41f-5a6943bc799c",
            "cwd": "/data00/codes/hc-android",
            "title": "hc-android Moshi 移植",
            "status": "working",
            "flags": ["--dangerously-skip-permissions"]
        }
    });
    let dialog_tree = describe(cx, &staged, "mods/sheet-side", false, dialog_props, updates("current", "current"), None).unwrap();
    assert!(dialog_tree.contains("takeover-dialog"), "{dialog_tree}");
    assert!(dialog_tree.contains("takeover-confirm"), "{dialog_tree}");
    assert!(dialog_tree.contains("接管 Claude Code 会话"), "{dialog_tree}");
    assert!(dialog_tree.contains("hc-android Moshi 移植"), "{dialog_tree}");

    // Chat while working with a draft always sends now: no queue and no
    // separate "send immediately" button appear above the composer.
    let working_values = fixture(true, props(), updates("current", "current"));
    let working_setup = r#"
        this.draft = "follow up now";
    "#;
    let working_tree = describe_with_values(cx, &staged, "mods/chat", working_values, Some(working_setup)).unwrap();
    assert!(working_tree.contains("chat-send-btn"), "{working_tree}");
    assert!(!working_tree.contains("chat-send-now-btn"), "{working_tree}");
    assert!(!working_tree.contains("立即发送"), "{working_tree}");
    assert!(!working_tree.contains("chat-queue-btn"), "{working_tree}");
    assert!(!working_tree.contains("chat-queue-strip"), "{working_tree}");
}

#[gpui::test]
fn chat_supports_copying_content_and_switching_permission_mode_at_bottom(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let setup = r#"
        const ctx = this.currentContext();
        const th = this.activeThread(ctx);
        th.permissionMode = "acceptEdits";
        th.messages = [
            { id: "u1", role: "user", text: "check status", at: 1000 },
            {
                id: "a1",
                role: "assistant",
                text: "All good.",
                model: "claude",
                at: 2000,
                work: [{ kind: "tool", title: "Bash", detail: "git status", output: "clean", status: "done" }],
            },
            { id: "e1", role: "assistant", text: "", error: "rate limited", at: 3000 },
        ];
        this.expandedWork.add("a1");
        this.modeOpen = true;
    "#;
    let tree = describe(cx, &staged, "mods/chat", false, props(), updates("current", "current"), Some(setup)).unwrap();
    assert!(tree.contains("chat-mode-pill"), "{tree}");
    assert!(tree.contains("chat-mode-popover"), "{tree}");
    assert!(tree.contains("chat-mode-default"), "{tree}");
    assert!(tree.contains("chat-mode-acceptEdits"), "{tree}");
    assert!(tree.contains("chat-mode-plan"), "{tree}");
    assert!(tree.contains("chat-mode-bypassPermissions"), "{tree}");
    assert!(tree.contains("u-txt-u1"), "{tree}");
    assert!(tree.contains("copy-u-u1"), "{tree}");
    assert!(tree.contains("md-a1"), "{tree}");
    assert!(tree.contains("copy-a1"), "{tree}");
    assert!(tree.contains("work-body-a1"), "{tree}");
    assert!(tree.contains("copy-work-a1-0"), "{tree}");
    assert!(tree.contains("err-txt-e1"), "{tree}");
    assert!(tree.contains("copy-err-e1"), "{tree}");
}

#[gpui::test]
fn chat_shows_live_full_access_while_the_terminal_reports_the_launcher_shell(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "idle", "report": {"app":"claude-code"},
        "foreground": {"name":"fish", "argv":[
            "/usr/bin/fish", "-lic", "command $argv[2..]; exec $argv[1] -li", "/usr/bin/fish",
            "claude", "--model", "sonnet", "--dangerously-skip-permissions"
        ]}
    }]));
    let setup = r#"
        this.activeThread(this.currentContext()).permissionMode = "acceptEdits";
        this.modeOpen = true;
    "#;
    let tree = describe_with_values(cx, &staged, "mods/chat", values, Some(setup)).unwrap();
    let pill = tree.lines().skip_while(|line| !line.contains("chat-mode-pill"))
        .take_while(|line| !line.contains("chat-model-pill")).collect::<Vec<_>>().join("\n");
    assert!(pill.contains("Full access") && !pill.contains("Auto-edit"), "{tree}");
    assert!(tree.contains("Permission mode for next Chat launch"), "{tree}");
}

#[gpui::test]
fn chat_shows_loading_instead_of_starter_prompts_until_the_agent_transcript_is_checked(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "idle", "report": {"app":"claude-code"}
    }]));
    let loading = describe_with_values(cx, &staged, "mods/chat", values.clone(), None).unwrap();
    assert!(loading.contains("Loading conversation") && !loading.contains("starter-0"), "{loading}");
    let ready = describe_with_values(cx, &staged, "mods/chat", values,
        Some("this.ensureTermSync(this.currentContext().terminalId).hasLoaded = true;")).unwrap();
    assert!(ready.contains("starter-0") && !ready.contains("chat-terminal-loading"), "{ready}");
}

#[gpui::test]
fn chat_renders_interactive_terminal_approval_ask_question_and_child_alerts(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();

    // 1. Live blocked terminal with Bash approval screen + another blocked agent in sidebar
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "blocked", "report": {"app": "claude-code"}
    }]));
    values.insert("agents".into(), json!([
        {"address": "t1", "pane": "p1", "space": "s1", "space_name": "app", "tab": "tab1", "tab_index": 1, "tab_name": "main", "status": "blocked", "program": {"key": "claude", "name": "Claude", "agent": true}, "title": "Claude", "seq": 2, "pinned": false, "focused": true, "labels": {}},
        {"address": "t2", "pane": "p2", "space": "s1", "space_name": "app", "tab": "tab2", "tab_index": 2, "tab_name": "worker", "status": "blocked", "program": {"key": "codex", "name": "Codex", "agent": true}, "title": "Codex", "seq": 1, "pinned": false, "focused": false, "labels": {}}
    ]));
    let approval_setup = r#"
        const sync = this.ensureTermSync(this.currentContext().terminalId);
        sync.hasLoaded = true;
        sync.rawScreen = [
          "Bash command",
          "  cargo test --locked",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. Yes, and don't ask again",
          "  3. No",
          "Esc to cancel"
        ].join("\n");
    "#;
    let approval_tree = describe_with_values(cx, &staged, "mods/chat", values.clone(), Some(approval_setup)).unwrap();
    assert!(approval_tree.contains("chat-terminal-prompt"), "{approval_tree}");
    assert!(approval_tree.contains("Command approval"), "{approval_tree}");
    assert!(approval_tree.contains("Do you want to proceed?"), "{approval_tree}");
    assert!(approval_tree.contains("prompt-opt-0"), "{approval_tree}");
    assert!(approval_tree.contains("prompt-opt-2"), "{approval_tree}");
    assert!(approval_tree.contains("chat-prompt-open-term"), "{approval_tree}");
    assert!(approval_tree.contains("chat-prompt-cancel"), "{approval_tree}");
    assert!(approval_tree.contains("chat-child-approvals"), "{approval_tree}");
    assert!(approval_tree.contains("child-focus-t2"), "{approval_tree}");
    assert!(approval_tree.contains("Needs you"), "{approval_tree}");

    // 2. Structured AskUserQuestion multi-step prompt from Claude transcript
    let ask_setup = r#"
        const sync = this.ensureTermSync(this.currentContext().terminalId);
        sync.hasLoaded = true;
        sync.transcript = {
          provider: "claude",
          model: "claude-opus-4-6",
          messages: [],
          pendingQuestion: {
            toolUseId: "ask-1",
            questions: [
              {
                id: "Approach",
                header: "Approach",
                question: "Which architecture do you prefer?",
                multiSelect: false,
                options: [
                  { label: "Mod-only", description: "Keep core minimal", preview: "" },
                  { label: "Hybrid", description: "Extend host API", preview: "" }
                ]
              },
              {
                id: "Tests",
                header: "Tests",
                question: "Which test suites?",
                multiSelect: true,
                options: [{ label: "Unit", description: "", preview: "" }]
              }
            ]
          },
          pendingPlan: null,
          pendingTool: null,
          todos: [],
          usage: null
        };
    "#;
    let ask_tree = describe_with_values(cx, &staged, "mods/chat", values, Some(ask_setup)).unwrap();
    assert!(ask_tree.contains("Question from agent"), "{ask_tree}");
    assert!(ask_tree.contains("1/2"), "{ask_tree}");
    assert!(ask_tree.contains("Which architecture do you prefer?"), "{ask_tree}");
    assert!(ask_tree.contains("prompt-q-opt-0"), "{ask_tree}");
    assert!(ask_tree.contains("prompt-q-opt-1"), "{ask_tree}");
    assert!(ask_tree.contains("Next question"), "{ask_tree}");

    // 3. Raw blocked fallback renders a compact live-terminal bar instead of a clipped static text dump + virtual key buttons
    let mut raw_values = fixture(true, props(), updates("current", "current"));
    raw_values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "blocked", "report": {"app": "claude-code"}
    }]));
    let raw_setup = r#"
        const sync = this.ensureTermSync(this.currentContext().terminalId);
        sync.hasLoaded = true;
        sync.rawScreen = Array.from({ length: 30 }, (_, i) => `Custom TUI line ${i + 1}`).join("\n");
    "#;
    let raw_tree = describe_with_values(cx, &staged, "mods/chat", raw_values, Some(raw_setup)).unwrap();
    assert!(raw_tree.contains("chat-terminal-prompt"), "{raw_tree}");
    assert!(raw_tree.contains("chat-prompt-open-term") && raw_tree.contains("chat-prompt-dismiss"), "{raw_tree}");
    assert!(!raw_tree.contains("prompt-raw-scroll") && !raw_tree.contains("prompt-key-enter"), "{raw_tree}");
}

#[gpui::test]
fn chat_renders_proposed_plan_diff_stats_context_meter_and_find_bar(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "idle", "report": {"app": "claude-code"}
    }]));
    let setup = r##"
        const thread = this.activeThread(this.currentContext());
        thread.usage = { totalContextTokens: 170000, maxContextTokens: 200000 };
        thread.todos = [
          { id: "1", content: "Parse prompts", status: "completed" },
          { id: "2", content: "Render UI", status: "in_progress" }
        ];
        thread.messages = [
          { id: "u1", role: "user", text: "Plan and update auth", attachments: [], at: 1700000000000 },
          {
            id: "a1", role: "assistant", text: "Updated auth flow.", at: 1700000002000, durationMs: 1800,
            model: "claude-opus-4-6",
            work: [{
              id: "w1", kind: "tool", toolCategory: "file-change", title: "Edit",
              filePath: "src/auth.ts", detail: "src/auth.ts", status: "done",
              diff: { added: 3, removed: 1, preview: "- old\n+ new1\n+ new2\n+ new3" },
              output: ""
            }],
            proposedPlan: {
              title: "Auth Plan",
              markdown: "# Auth Plan\n\n" + Array.from({ length: 24 }, (_, i) => `- Step ${i + 1}`).join("\n")
            }
          },
          { id: "s1", role: "system", kind: "compaction", title: "Context compacted", detail: "170K tokens", at: 1700000003000 }
        ];
        this.expandedWork.add("a1");
        this.findOpen = true;
        this.findQuery = "auth";
    "##;
    let tree = describe_with_values(cx, &staged, "mods/chat", values, Some(setup)).unwrap();
    assert!(tree.contains("chat-context-pill") && tree.contains("85%"), "{tree}");
    assert!(tree.contains("chat-tasks-pill") && tree.contains("1/2"), "{tree}");
    assert!(tree.contains("chat-find-bar") && tree.contains("chat-find-count"), "{tree}");
    assert!(tree.contains("plan-card-a1") && tree.contains("Auth Plan") && tree.contains("Expand full plan"), "{tree}");
    assert!(tree.contains("+3") && tree.contains("-1"), "{tree}");
    assert!(tree.contains("Context compacted"), "{tree}");
    assert!(tree.contains("cite-a1") && tree.contains("fork-a1"), "{tree}");

    // When a large transcript has earlier unloaded pages, render the lazy "Load earlier messages" bar at top.
    let mut lazy_values = fixture(true, props(), updates("current", "current"));
    lazy_values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "idle", "report": {"app": "claude-code"}
    }]));
    let lazy_setup = r#"
        const sync = this.ensureTermSync(this.currentContext().terminalId);
        sync.hasLoaded = true;
        sync.hasEarlier = true;
        sync.startOffset = 12;
        sync.filePath = "/tmp/big.jsonl";
        sync.transcript = {
          provider: "claude",
          model: "DeepSeek-V4.1-Flash",
          messages: [{ id: "a-tail", role: "assistant", text: "Latest reply", work: [], at: 1700000002000 }],
          todos: [],
          usage: null,
        };
    "#;
    let lazy_tree = describe_with_values(cx, &staged, "mods/chat", lazy_values, Some(lazy_setup)).unwrap();
    assert!(lazy_tree.contains("chat-load-earlier") && lazy_tree.contains("12 earlier"), "{lazy_tree}");
}

#[gpui::test]
fn chat_renders_left_gutter_timeline_minimap_with_fisheye_and_hover_preview(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "idle", "report": {"app": "claude-code"}
    }]));

    // 1. Single turn: minimap stays hidden (< 2 turns)
    let single_setup = r#"
        const thread = this.activeThread(this.currentContext());
        thread.messages = [
          { id: "u1", role: "user", text: "Hello", attachments: [], at: 1700000000000 },
          { id: "a1", role: "assistant", text: "Hi there", work: [], at: 1700000001000 }
        ];
    "#;
    let single_tree = describe_with_values(cx, &staged, "mods/chat", values.clone(), Some(single_setup)).unwrap();
    assert!(!single_tree.contains("chat-minimap"), "{single_tree}");

    // 2. Four turns with hovered mark 1: renders rail, fisheye widths (24/16/10), and floating preview card
    let multi_setup = r#"
        const thread = this.activeThread(this.currentContext());
        thread.messages = [
          { id: "u1", role: "user", text: "First question", attachments: [], at: 1700000000000 },
          { id: "a1", role: "assistant", text: "First answer", work: [], at: 1700000001000 },
          { id: "u2", role: "user", text: "谢谢", attachments: [], at: 1700000002000 },
          { id: "a2", role: "assistant", text: "不客气！有其他需要随时说。", work: [], at: 1700000003000 },
          { id: "u3", role: "user", text: "Third question", attachments: [], at: 1700000004000 },
          { id: "a3", role: "assistant", text: "Third answer", work: [], at: 1700000005000 },
          { id: "u4", role: "user", text: "Fourth question", attachments: [], at: 1700000006000 },
          { id: "a4", role: "assistant", text: "Fourth answer", work: [], at: 1700000007000 }
        ];
        this.minimapHovered = true;
        this.minimapHoverIndex = 1;
    "#;
    let tree = describe_with_values(cx, &staged, "mods/chat", values, Some(multi_setup)).unwrap();
    assert!(tree.contains("chat-minimap"), "{tree}");
    assert!(tree.contains(".right[Number(14.0)]"), "{tree}");
    assert!(tree.contains("chat-minimap-rail"), "{tree}");
    assert!(tree.contains("minimap-mark-0"), "{tree}");
    assert!(tree.contains("minimap-mark-1"), "{tree}");
    assert!(tree.contains("minimap-mark-2"), "{tree}");
    assert!(tree.contains("minimap-mark-3"), "{tree}");
    assert!(tree.contains(".w[Number(24.0)]"), "{tree}");
    assert!(tree.contains(".w[Number(16.0)]"), "{tree}");
    assert!(tree.contains(".w[Number(10.0)]"), "{tree}");
    assert!(tree.contains("chat-minimap-preview"), "{tree}");
    assert!(tree.contains("谢谢") && tree.contains("不客气！有其他需要随时说。"), "{tree}");
    // Right-side minimap puts preview card BEFORE the rail so it opens to the left.
    assert!(tree.find("chat-minimap-preview").unwrap() < tree.find("chat-minimap-rail").unwrap(), "{tree}");
}

#[gpui::test]
fn chat_renders_voice_tts_selection_bar_markdown_artifacts(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("terminals".into(), json!([{
        "address": "t1", "state": "live", "status": "idle", "report": {"app": "claude-code"}
    }]));

    let setup = r##"
        const thread = this.activeThread(this.currentContext());
        thread.messages = [
          { id: "u1", role: "user", text: "Show diagram, table and html", attachments: [], at: 1700000000000 },
          {
            id: "a1", role: "assistant", at: 1700000002000, model: "claude-opus-4-6", work: [],
            text: [
              "```mermaid",
              "flowchart LR",
              "  A[Browser] -->|HTTP| B[Server]",
              "```",
              "",
              "| Name | Value |",
              "| --- | --- |",
              "| Alpha | 42 |",
              "",
              "```html",
              "<div><h3>Widget</h3><p>Live HTML</p></div>",
              "```"
            ].join("\n")
          }
        ];
        this.selectedText = "Live HTML";
        this.voiceActive = true;
        this.voiceReady = true;
        this.voicePartial = "listening text";
        this.ttsStreamId = "tts-1";
        this.ttsMsgId = "a1";
        this.ttsText = "Reading aloud sample";
    "##;

    let tree = describe_with_values(cx, &staged, "mods/chat", values, Some(setup)).unwrap();
    // Mermaid and HTML artifact cards; the table stays native, with its own
    // Copy/Export actions hung off `table_actions` rather than a second card.
    assert!(tree.contains("artifact-mermaid-a1-0") && tree.contains("Mermaid · Flowchart") && tree.contains("Browser") && tree.contains("Server"), "{tree}");
    assert!(tree.contains("md-a1") && tree.contains(":table_actions(fn)"), "{tree}");
    assert!(!tree.contains("artifact-table-a1-0"), "{tree}");
    assert!(tree.contains("artifact-html-a1-0") && tree.contains("Open in Browser") && tree.contains("Widget"), "{tree}");
    // Voice dictation bar + Mic button + Read Aloud bar + Selection floating bar
    assert!(tree.contains("chat-voice-btn"), "{tree}");
    assert!(tree.contains("chat-voice-bar") && tree.contains("Listening") && tree.contains("listening text"), "{tree}");
    assert!(tree.contains("chat-read-aloud-bar") && tree.contains("chat-tts-rate") && tree.contains("chat-tts-stop"), "{tree}");
    assert!(tree.contains("chat-selection-bar") && tree.contains("sel-cite-btn") && tree.contains("sel-tts-btn"), "{tree}");
    // Rewind is gone: no rewind button on a user turn and no rewind dialog.
    assert!(!tree.contains("rewind-u1") && !tree.contains("chat-rewind-dialog"), "{tree}");
}

#[gpui::test]
fn palette_lists_the_entries_mods_declare_in_their_mod_json(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let probe = staged.0.join("mods/probe");
    std::fs::create_dir_all(&probe).unwrap();
    std::fs::write(probe.join("main.js"), "export default () => null;").unwrap();
    std::fs::write(probe.join("mod.json"), r#"{"place":"none","palette":[{"title":"Probe entry","command":"mod.open","args":{"name":"probe"},"words":"zebra"}]}"#).unwrap();
    let mut values = fixture(true, props(), updates("current", "current"));
    values.insert("appHome".into(), json!(staged.0.to_string_lossy()));
    let calls = Rc::new(RefCell::new(Calls::default()));
    let home = staged.0.join("login-home");
    std::fs::create_dir(&home).unwrap();
    let policy = Policy::new()
        .with_storage_path(staged.0.join("store-palette.json"))
        .with_capabilities(capabilities_at(home, staged.0.clone(), true))
        .with_host_module(module(values, calls.clone())).unwrap();
    let root = staged.wrapper("frame/palette", "this.query = 'zebra';");
    let window = cx.add_window(|_, _| Empty);
    let mut session = window.update(cx, |_, window, cx| {
        DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), root, policy, window, cx).unwrap()
    }).unwrap();
    cx.run_until_parked();
    window.update(cx, |_, window, cx| {
        let tree = session.describe(window, cx).unwrap();
        assert!(tree.contains("Probe entry"), "{tree}");
        window.remove_window();
    }).unwrap();
    cx.run_until_parked();
    assert!(calls.borrow().unexpected.is_empty(), "{:?}", calls.borrow().unexpected);
}

#[gpui::test]
fn option_key_settings_are_only_shown_on_macos(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for platform in ["linux", "windows", "macos"] {
        let mut p = props();
        p["section"] = json!("keyboard");
        let mut values = fixture(true, p, updates("current", "current"));
        values.insert("window".into(), json!({"platform":platform}));
        let tree = describe_with_values(cx, &staged, "frame/settings", values, None).unwrap();
        for value in ["auto", "on", "off", "left", "right"] {
            assert_eq!(tree.contains(&format!("st-option-{value}")), platform == "macos", "{platform}: {tree}");
        }
        assert_eq!(tree.contains("st-s-keyboard"), platform == "macos", "{platform}: {tree}");
    }
}

#[gpui::test]
fn settings_sections_and_updates(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let start = Instant::now();
    let staged = Staged::new();
    for section in ["look", "alerts", "privacy", "updates"] {
        let mut p = props();
        p["section"] = json!(section);
        describe(cx, &staged, "frame/settings", true, p, updates("current", "current"), None).unwrap();
    }
    for app in ["source", "current", "ready"] {
        for core in ["current", "ready", "error", "managed", "updating"] {
            let mut p = props();
            p["section"] = json!("updates");
            let tree = describe(cx, &staged, "frame/settings", true, p, updates(app, core), None)
                .unwrap_or_else(|e| panic!("updates/{app}/{core}: {e:#}"));
            if app == "current" && core == "current" {
                assert!(
                    tree.contains("check-app") && tree.contains("check-core"),
                    "both update buttons must exist: {tree}"
                );
            }
        }
    }
    for (checking, checked, asked) in [
        (false, None, false), (false, None, true),
        (true, None, false), (true, None, true),
        (true, Some(1700000000u64), false), (true, Some(1700000000), true),
        (false, Some(1700000000), false), (false, Some(1700000000), true),
    ] {
        let mut p = props();
        p["section"] = json!("updates");
        let mut u = updates("current", "current");
        u["checked"] = json!(checked);
        u["checking"] = json!(checking);
        let setup = asked.then_some("this.asked = Date.now();");
        let tree = describe(cx, &staged, "frame/settings", true, p, u, setup).unwrap();
        let succeeded = !checking && checked.is_some();
        assert_eq!(tree.contains("Up to date"), succeeded, "success requires a completed, successful check: {tree}");
        if !checking && checked.is_none() {
            assert!(tree.contains("check-app") && tree.contains("check-core"), "failed checks must remain retryable: {tree}");
        }
        assert!(tree.contains(if checking { "Checking" } else if succeeded { "Up to date" } else { "Check your connection" }), "check status missing: {tree}");
    }
    eprintln!("27 settings cases, each twice: {:?}", start.elapsed());
}

#[gpui::test]
fn animated_images_advance_with_explicit_and_implicit_ids(cx: &mut TestAppContext) {
    use gpui::{Styled as _, http_client::{AsyncBody, FakeHttpClient, Response}};
    use image::{Delay, Frame, Rgba, RgbaImage, codecs::gif::GifEncoder};
    use std::{sync::Arc, time::Duration};

    cx.update(herdr_shell::init);
    let mut bytes = Vec::new();
    {
        let mut encoder = GifEncoder::new(&mut bytes);
        for color in [[255, 0, 0, 255], [0, 255, 0, 255]] {
            encoder.encode_frame(Frame::from_parts(RgbaImage::from_pixel(2, 2, Rgba(color)), 0, 0, Delay::from_numer_denom_ms(20, 1))).unwrap();
        }
    }
    let (ready, waiting) = async_channel::unbounded::<()>();
    let client = FakeHttpClient::create(move |_| {
        let bytes = bytes.clone();
        let waiting = waiting.clone();
        async move {
            waiting.recv().await.unwrap();
            Ok(Response::builder().status(200).body(AsyncBody::from(bytes)).unwrap())
        }
    });
    cx.update(|cx| cx.set_http_client(client));
    let staged = Staged::new();
    for explicit in [false, true] {
        let runtime = ShellRuntime::new_isolated().unwrap();
        let url = format!("https://images.example/animation-{explicit}.gif");
        let source = format!("import {{ View, image }} from 'gpui-kit'; export default class Demo extends View {{ render() {{ return image('{url}'){}.size(20); }} }}", if explicit { ".id('clip')" } else { "" });
        std::fs::write(staged.0.join("main.js"), source).unwrap();
        let context = cx.add_empty_window();
        let view = context.update(|window, cx| {
            let root = runtime.try_load(&staged.0, window, cx).unwrap();
            root.read(cx).content().clone()
        });
        struct AnimationRoot(gpui::AnyView);
        impl gpui::Render for AnimationRoot {
            fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
                self.0.clone().cached(gpui::StyleRefinement::default().size_full())
            }
        }
        // Load while inactive, then tick frames explicitly so the executor can park.
        context.deactivate_window();
        let root = context.update(|window, cx| window.replace_root(cx, |_, _| AnimationRoot(view.clone())));
        context.run_until_parked();
        // A cached subtree must keep its pending load across an unrelated parent draw.
        context.update(|_, cx| root.update(cx, |_, cx| cx.notify()));
        context.run_until_parked();
        ready.try_send(()).unwrap();
        context.run_until_parked();
        let resource = gpui::Resource::Uri(url.into());
        let still: Arc<gpui::RenderImage> = context.update(|_, cx| cx.fetch_asset::<gpui::ImgResourceLoader>(&resource).unwrap().unwrap());
        assert_eq!(still.frame_count(), 1);
        let data = context.update(|window, _| window.displayed_images().into_iter().find(|image| image.frame_count() == 2)).unwrap();
        assert_eq!(data.as_bytes(0).unwrap().as_ptr(), still.as_bytes(0).unwrap().as_ptr());
        context.update(|window, cx| {
            window.replace_root(cx, |_, _| Empty);
            window.activate_window();
        });
        context.run_until_parked();
        context.update(|window, cx| { window.replace_root(cx, |_, _| AnimationRoot(view.clone())); });
        let draw = |context: &mut gpui::VisualTestContext| {
            context.update(|window, cx| {
                window.simulate_next_frame(cx);
                window.draw(cx).clear(cx);
            });
        };
        draw(context);
        assert!(context.update(|window, _| window.is_window_active()));
        assert_eq!(data.frame_count(), 2);
        assert!(context.update(|window, _| window.has_image_frame_atlas_entry(&data, 0)));
        assert!(!context.update(|window, _| window.has_image_frame_atlas_entry(&data, 1)));
        // GPUI's image clock is wall time, not the test executor's clock.
        std::thread::sleep(Duration::from_millis(25));
        draw(context);
        assert!(context.update(|window, _| window.has_image_frame_atlas_entry(&data, 1)), "the next animation frame must paint (explicit id: {explicit})");
        assert!(context.update(|window, _| window.has_image_frame_atlas_entry(&data, 0)));
        std::thread::sleep(Duration::from_millis(25));
        draw(context);
        assert!(context.update(|window, _| window.has_image_frame_atlas_entry(&data, 0)));
        assert!(context.update(|window, _| window.has_image_frame_atlas_entry(&data, 1)));
        context.update(|window, cx| { window.replace_root(cx, |_, _| Empty); });
        context.deactivate_window();
    }
}

#[gpui::test]
fn settings_keep_notes_in_the_whats_new_window(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let notes = json!([
        {"version":"1.8.0","date":"2026-10-26","items":[{"headline":"Newest headline","detail":"Newest details","fixed":false,"media":[]},{"headline":"","detail":"Newest fix","fixed":true,"media":[]}],"spotlight":true},
        {"version":"1.7.0","date":"2026-10-25","items":[{"headline":"Older headline","detail":"Older details","fixed":false,"media":[]},{"headline":"Another older headline","detail":"Hidden detail","fixed":false,"media":[]}],"spotlight":true}
    ]);
    let mut update = updates("ready", "current");
    update["notes"] = notes.clone();
    let mut p = props();
    p["section"] = json!("updates");
    let tree = describe(cx, &staged, "frame/settings", true, p, update.clone(), None).unwrap();
    assert!(tree.contains("st-whats-new") && tree.contains("st-app-update") && tree.contains("st-check-core"));
    assert!(!tree.contains("Newest details") && !tree.contains("Older headline"));
    let mut p = props();
    p["notes"] = notes;
    let tree = describe(cx, &staged, "frame/whatsnew", true, p, update, None).unwrap();
    assert!(tree.contains("Newest details") && tree.contains("Older details"));
    assert!(tree.contains("Also fixed") && tree.contains("Newest fix"));
    assert!(tree.contains("Oct 26") && !tree.contains("2026-10-26"));
}

#[gpui::test]
fn local_state_and_overlay_initial_descriptions(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let start = Instant::now();
    let staged = Staged::new();
    for page in 1..=4 {
        let tree = describe(
            cx,
            &staged,
            "frame/welcome",
            true,
            props(),
            updates("current", "current"),
            Some(&format!("this.page = {page};")),
        )
        .unwrap();
        let expected = ["Herdr runs your terminals in the background", "Add your other machines", "Choose your panels", "Make it yours"][page - 1];
        assert!(tree.contains(expected), "welcome page {page}: {tree}");
    }
    for setup in ["", "this.sent = true;", "this.error = 'Fixture error';"] {
        let tree = describe(
            cx,
            &staged,
            "frame/feedback",
            true,
            props(),
            updates("current", "current"),
            Some(setup),
        )
        .unwrap();
        assert!(tree.contains("feedback"), "{tree}");
        if setup.is_empty() {
            assert!(
                tree.contains("Input #") && tree.contains("Textarea #") && tree.contains("A prefilled message"),
                "{tree}"
            );
        } else {
            assert!(
                tree.contains(if setup.contains("sent") { "Sent. Thanks" } else { "Fixture error" }),
                "{tree}"
            );
        }
    }
    for query in ["settings", "no-such-command"] {
        let tree = describe(
            cx,
            &staged,
            "frame/palette",
            true,
            props(),
            updates("current", "current"),
            Some(&format!("this.query = {query:?};")),
        )
        .unwrap();
        // The query sits in a native text field; what the list shows tells it apart.
        let expected = if query == "settings" { "Settings" } else { "Nothing matches" };
        assert!(tree.contains(expected), "palette query {query}: {tree}");
    }
    // Reviewed overlay contract table, not extracted from arbitrary JS call sites.
    let scenarios = [
        ("mods/menu", json!({"tab":"pane","target":{"pane":"p1","terminal":"t1"}})),
        ("mods/menu", json!({"tab":"tab","target":{"id":"tab1","space":"s1"}})),
        ("mods/menu", json!({"tab":"space","target":{"id":"s1"}})),
        ("mods/prompt", json!({"machines":true})),
        (
            "mods/confirm",
            json!({"title":"Close space?","command":{"name":"space.close","args":{"id":"s1"}}}),
        ),
        (
            "mods/toast",
            json!({"title":"Done","body":"Build complete","level":"success","action":{"name":"app.help"}}),
        ),
        ("mods/peek", json!({"terminal":"t1"})),
        ("mods/peek", json!({"terminal":"missing"})),
        ("mods/worktree", json!({"space":"s1","action":"new"})),
        ("mods/worktree", json!({"space":"s1","action":"remove"})),
    ];
    let entries = staged.entries();
    for (entry, patch) in scenarios {
        assert!(entries.iter().any(|e| e == entry), "orphan scenario: {entry}");
        let mut p = props();
        p.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
        let tree = describe(cx, &staged, entry, true, p, updates("current", "current"), None).unwrap();
        if patch["tab"] == "pane" {
            let at = |label: &str| tree.find(label).unwrap_or_else(|| panic!("{label} missing: {tree}"));
            assert!(at("Rename") < at("Split right"), "Rename leads the pane menu: {tree}");
        }
    }
    eprintln!("18 local-state/overlay cases, each twice: {:?}", start.elapsed());
}

#[gpui::test]
fn duplicate_element_negative_control(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let dir = staged.0.join("negative");
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("main.js"), "import { View, div } from 'gpui-kit'; export default class Bad extends View { render() { const child = div().child('reused'); return div().child(div().child(child)).child(div().child(child)); } }").unwrap();
    let error = describe(cx, &staged, "negative", false, props(), updates("current", "current"), None).unwrap_err();
    assert!(format!("{error:#}").contains("already added to a parent"), "{error:#}");
}

#[gpui::test]
fn shipped_layouts_and_keys(cx: &mut gpui::TestAppContext) {
    let staged = Staged::new();
    let mods: BTreeSet<_> = staged
        .entries()
        .into_iter()
        .filter_map(|p| p.strip_prefix("mods/").map(str::to_owned))
        .collect();
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults/layouts");
    let mut layouts = BTreeSet::new();
    fn references(v: &Value, mods: &BTreeSet<String>) {
        match v {
            Value::Object(o) => {
                if let Some(Value::String(name)) = o.get("mod") {
                    assert!(mods.contains(name), "unknown layout mod {name}");
                }
                for v in o.values() {
                    references(v, mods);
                }
            }
            Value::Array(a) => {
                for v in a {
                    references(v, mods);
                }
            }
            _ => {}
        }
    }
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        serde_json::from_str::<Node>(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        references(&serde_json::from_str::<Value>(&text).unwrap(), &mods);
        layouts.insert(path.file_stem().unwrap().to_str().unwrap().to_owned());
    }
    assert_eq!(layouts, crate::window::shipped_layouts().into_iter().map(str::to_owned).collect());
    let mod_commands = ["ribbon.next"];
    for text in [
        include_str!("../../defaults/keys.json"),
        include_str!("../../defaults/keys.macos.json"),
    ] {
        cx.read(|cx| crate::keys::parse(text, cx)).unwrap();
        let sections: BTreeMap<String, BTreeMap<String, String>> = serde_json::from_str(text).unwrap();
        for bindings in sections.values() {
            for action in bindings.values() {
                let name = action.split(':').next().unwrap();
                if let Some(command) = crate::commands::find(name) {
                    let args = match action.split_once(':') {
                        Some((_, value)) => {
                            assert!(!command.args.is_empty(), "unexpected shipped key argument {action}");
                            crate::commands::shorthand(command, value)
                        }
                        None => Value::Null,
                    };
                    crate::commands::validate_args(command, &args).unwrap();
                    assert!(crate::commands::missing(command, &args).is_none(), "missing shipped key argument {action}");
                }
                assert!(
                    action == "terminal"
                        || action.starts_with("send:")
                        || crate::commands::COMMANDS.iter().any(|c| c.name == name)
                        || (mod_commands.contains(&name) && mods.contains(name.split('.').next().unwrap())),
                    "unknown shipped key action {action}"
                );
            }
        }
    }
}

#[gpui::test]
fn picker_scrolls_the_selection_into_view(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    let tabs: Vec<Value> = (1..=12)
        .map(|i| json!({"id":format!("tab{i}"),"index":i,"name":format!("Task {i}"),"active":i==1,"status":"done","panes":1,"zoomed":false,"settled":false,"settled_at":null,"changed_at":null,"working_since":null}))
        .collect();
    values.insert("spaces".into(), json!([
        {"id":"s1","index":1,"name":"Local","folder":"/fixture/project","machine":null,"branch":"main","active":true,"status":"working","tabs":tabs}
    ]));
    // Selecting the last row (with the arrows) must scroll it into the visible 320px.
    let tree = describe_with_values(cx, &staged, "mods/picker", values, Some("this.at = 999; cx.notify();")).unwrap();
    let top = tree.lines()
        .find(|l| l.contains("pk-space-here"))
        .unwrap_or_else(|| panic!("selected row missing: {tree}"));
    let px: f64 = top.split(".top[Number(").nth(1).unwrap_or_else(|| panic!("selected row must be placed inside the scrolled list: {tree}")).split(")").next().unwrap().parse().unwrap();
    assert!(px <= 320.0 - 32.0, "selected row at {px}px is below the visible list: {tree}");
}

#[gpui::test]
fn status_bar_shows_the_real_palette_key(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut bound = fixture(true, props(), updates("current", "current"));
    bound.insert("keys".into(), json!([{"section":"global","keys":"ctrl-p","action":"app.palette"}]));
    let tree = describe_with_values(cx, &staged, "mods/workspace-status", bound, None).unwrap();
    assert!(tree.contains("Ctrl P  commands"), "hint must show the real binding: {tree}");
    assert!(!tree.contains("⇧ P"), "stale hardcoded hint: {tree}");

    let mut unbound = fixture(true, props(), updates("current", "current"));
    unbound.insert("keys".into(), json!([{"section":"global","keys":"ctrl-k","action":"app.help"}]));
    let tree = describe_with_values(cx, &staged, "mods/workspace-status", unbound, None).unwrap();
    assert!(tree.contains("text \"commands\""), "unbound hint still offers commands without inventing a key: {tree}");
}

#[gpui::test]
fn chat_tab_switch_returns_to_exact_bottom_with_large_async_markdown(cx: &mut TestAppContext) {
    use gpui::{VisualTestContext, point, px};
    use std::cell::RefCell;

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import Chat from "./mods/chat/main.js";
import { report } from "probe";

const LONG_MD = Array.from({ length: 120 }, (_, i) => `- Line ${i}: ${"detail ".repeat(12)}`).join("\n");

export default class extends View {
  init(props, cx) {
    this.activeTab = "t1";
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.chat = new Chat();
    this.chat.init(props, cx);
    this.chat.currentContext = () => ({
      scopeKey: `terminal:${this.activeTab}`,
      terminalId: this.activeTab,
      tabId: this.activeTab,
      spaceId: "s1",
      spaceName: "Local",
      terminalName: this.activeTab,
      branch: "main",
      cwd: "/fixture/project",
      machine: null,
    });
    const seed = (id, messages) => {
      const sync = this.chat.ensureTermSync(id);
      sync.hasLoaded = true;
      sync.provider = "claude";
      sync.sessionId = `sess-${id}`;
      sync.transcript = { messages, pendingTool: null, pendingQuestion: null, pendingPlan: null, todos: [], usage: null };
    };
    seed("t1", [
      { id: "m1", role: "user", text: "First prompt", at: 1 },
      { id: "m2", role: "assistant", text: LONG_MD, work: [], at: 2 },
      { id: "m3", role: "user", text: "Second prompt", at: 3 },
      { id: "m4", role: "assistant", text: LONG_MD, work: [], at: 4 },
    ]);
    seed("t2", [
      { id: "b1", role: "user", text: "Quick tab B question", at: 5 },
      { id: "b2", role: "assistant", text: "Short answer in tab B.", work: [], at: 6 },
    ]);
  }
  render(cx) {
    return div().w(720).h(480).track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (e.key === "1") { this.activeTab = "t1"; cx.notify(); return; }
        if (e.key === "2") { this.activeTab = "t2"; cx.notify(); return; }
        if (e.key === "n") { cx.notify(); return; }
        if (e.key === "r") {
          const offset = this.chat.timelineScroll.offset();
          const content = this.chat.timelineScroll.content_size();
          const viewport = this.chat.timelineScroll.viewport_size();
          report(offset.y, content.height, viewport.height, this.chat.timeline.following ? 1 : 0);
        }
      })
      .child(this.chat.render(cx));
  }
}
"#).unwrap();

    let mut values = fixture(true, Value::Null, updates("current", "current"));
    values.insert("checking".into(), json!(true));
    values.insert("terminals".into(), json!([
        {"address": "t1", "state": "live", "status": "idle", "program": {"key": "claude", "name": "Claude", "agent": true}},
        {"address": "t2", "state": "live", "status": "idle", "program": {"key": "claude", "name": "Claude", "agent": true}}
    ]));
    let reports = Rc::new(RefCell::new(Vec::<[f64; 4]>::new()));
    let sink = reports.clone();
    let policy = Policy::new()
        .with_host_module(module(values, Default::default())).unwrap()
        .with_host_module(HostModule::new("probe").function("report", move |a| {
            sink.borrow_mut().push([a.number(0)?, a.number(1)?, a.number(2)?, a.number(3)?]);
            Ok(herdr_shell::HostValue::Null)
        }))
        .unwrap();
    herdr_shell::policy::set_default(policy);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&staged.0, window, cx).unwrap()));
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let settle = |context: &mut VisualTestContext| {
        for _ in 0..6 {
            context.run_until_parked();
            context.update(|window, cx| {
                window.simulate_next_frame(cx);
                window.draw(cx).clear(cx);
            });
            context.run_until_parked();
        }
    };
    let read = |context: &mut VisualTestContext| -> [f64; 4] {
        reports.borrow_mut().clear();
        context.simulate_keystrokes("r");
        context.run_until_parked();
        *reports.borrow().last().expect("probe report")
    };

    // 1. Initial load of tab 1 (two >4 KiB async markdown messages + py(12)): must settle at exact bottom.
    settle(&mut context);
    let [off1, content1, vp1, follow1] = read(&mut context);
    assert!(content1 > vp1 * 3., "tab 1 async markdown must expand past 3x viewport: content={content1}, vp={vp1}");
    assert!((off1 + vp1 - content1).abs() <= 1., "tab 1 initial load must land at bottom: off={off1}, vp={vp1}, content={content1}");
    assert_eq!(follow1, 1.);

    // 2. Switch to short tab 2 (at its own bottom), then switch back to tall tab 1.
    context.simulate_keystrokes("2");
    settle(&mut context);
    context.simulate_keystrokes("1");
    settle(&mut context);
    let [off_back, content_back, vp_back, follow_back] = read(&mut context);
    assert!(content_back > vp_back * 3., "tab 1 async markdown must re-expand after returning: content={content_back}, vp={vp_back}");
    assert!(
        (off_back + vp_back - content_back).abs() <= 1.,
        "switching tab 1 -> tab 2 -> tab 1 must return to the very bottom, not the middle: off={off_back}, vp={vp_back}, content={content_back}"
    );
    assert_eq!(follow_back, 1.);

    // 3. Scroll up manually with the mouse wheel, then trigger a re-render: must stay scrolled up and pause following.
    let pt = point(px(360.), px(200.));
    context.simulate_mouse_move(pt, None, Default::default());
    context.simulate_event(gpui::ScrollEvent {
        position: pt,
        delta: gpui::ScrollDelta::Pixels(point(px(0.), px(300.))),
        ..Default::default()
    });
    settle(&mut context);
    context.simulate_keystrokes("n");
    settle(&mut context);
    let [off_up, content_up, vp_up, follow_up] = read(&mut context);
    assert!(
        off_up + vp_up < content_up - 150.,
        "scrolling up after tab switch must not yank back to bottom: off={off_up}, vp={vp_up}, content={content_up}"
    );
    assert_eq!(follow_up, 0., "following must pause after reader scrolls up");
}

#[gpui::test]
fn chat_tab_switch_preserves_each_tabs_scroll_position(cx: &mut TestAppContext) {
    use gpui::{VisualTestContext, point, px};
    use std::cell::RefCell;

    cx.update(herdr_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { View, div } from "gpui-kit";
import Chat from "./mods/chat/main.js";
import { report } from "probe";

const LONG_A = Array.from({ length: 120 }, (_, i) => `- Tab A line ${i}: ${"alpha ".repeat(12)}`).join("\n");
const LONG_B = Array.from({ length: 100 }, (_, i) => `- Tab B line ${i}: ${"beta ".repeat(12)}`).join("\n");

export default class extends View {
  init(props, cx) {
    this.activeTab = "t1";
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.chat = new Chat();
    this.chat.init(props, cx);
    this.chat.currentContext = () => ({
      scopeKey: `terminal:${this.activeTab}`,
      terminalId: this.activeTab,
      tabId: this.activeTab,
      spaceId: "s1",
      spaceName: "Local",
      terminalName: this.activeTab,
      branch: "main",
      cwd: "/fixture/project",
      machine: null,
    });
    const seed = (id, messages) => {
      const sync = this.chat.ensureTermSync(id);
      sync.hasLoaded = true;
      sync.provider = "claude";
      sync.sessionId = `sess-${id}`;
      sync.transcript = { messages, pendingTool: null, pendingQuestion: null, pendingPlan: null, todos: [], usage: null };
    };
    seed("t1", [
      { id: "a1", role: "user", text: "Tab 1 first", at: 1 },
      { id: "a2", role: "assistant", text: LONG_A, work: [], at: 2 },
      { id: "a3", role: "user", text: "Tab 1 second", at: 3 },
      { id: "a4", role: "assistant", text: LONG_A, work: [], at: 4 },
    ]);
    seed("t2", [
      { id: "b1", role: "user", text: "Tab 2 first", at: 5 },
      { id: "b2", role: "assistant", text: LONG_B, work: [], at: 6 },
      { id: "b3", role: "user", text: "Tab 2 second", at: 7 },
      { id: "b4", role: "assistant", text: LONG_B, work: [], at: 8 },
    ]);
  }
  render(cx) {
    return div().w(720).h(480).track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (e.key === "1") { this.activeTab = "t1"; cx.notify(); return; }
        if (e.key === "2") { this.activeTab = "t2"; cx.notify(); return; }
        if (e.key === "r") {
          const offset = this.chat.timelineScroll.offset();
          const content = this.chat.timelineScroll.content_size();
          const viewport = this.chat.timelineScroll.viewport_size();
          report(offset.y, content.height, viewport.height, this.chat.timeline.following ? 1 : 0);
        }
      })
      .child(this.chat.render(cx));
  }
}
"#).unwrap();

    let mut values = fixture(true, Value::Null, updates("current", "current"));
    values.insert("checking".into(), json!(true));
    values.insert("terminals".into(), json!([
        {"address": "t1", "state": "live", "status": "idle", "program": {"key": "claude", "name": "Claude", "agent": true}},
        {"address": "t2", "state": "live", "status": "idle", "program": {"key": "claude", "name": "Claude", "agent": true}}
    ]));
    let reports = Rc::new(RefCell::new(Vec::<[f64; 4]>::new()));
    let sink = reports.clone();
    let policy = Policy::new()
        .with_host_module(module(values, Default::default())).unwrap()
        .with_host_module(HostModule::new("probe").function("report", move |a| {
            sink.borrow_mut().push([a.number(0)?, a.number(1)?, a.number(2)?, a.number(3)?]);
            Ok(herdr_shell::HostValue::Null)
        }))
        .unwrap();
    herdr_shell::policy::set_default(policy);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&staged.0, window, cx).unwrap()));
    let mut context = VisualTestContext::from_window(window.into(), cx);
    let settle = |context: &mut VisualTestContext| {
        for _ in 0..6 {
            context.run_until_parked();
            context.update(|window, cx| {
                window.simulate_next_frame(cx);
                window.draw(cx).clear(cx);
            });
            context.run_until_parked();
        }
    };
    let read = |context: &mut VisualTestContext| -> [f64; 4] {
        reports.borrow_mut().clear();
        context.simulate_keystrokes("r");
        context.run_until_parked();
        *reports.borrow().last().expect("probe report")
    };
    let wheel = |context: &mut VisualTestContext, dy: f32| {
        let pt = point(px(360.), px(200.));
        context.simulate_mouse_move(pt, None, Default::default());
        context.simulate_event(gpui::ScrollEvent {
            position: pt,
            delta: gpui::ScrollDelta::Pixels(point(px(0.), px(dy))),
            ..Default::default()
        });
        settle(context);
    };

    // 1. Tab 1 starts at bottom, then user scrolls up 900px and immediately switches to Tab 2.
    settle(&mut context);
    wheel(&mut context, 900.);
    let [tab1_saved, tab1_content, tab1_vp, _] = read(&mut context);
    assert!(tab1_saved + tab1_vp < tab1_content - 400., "tab 1 should be scrolled mid-history: off={tab1_saved}");

    // 2. Tab 2 starts at bottom, then user scrolls up 450px and switches back to Tab 1.
    context.simulate_keystrokes("2");
    settle(&mut context);
    let [tab2_init, tab2_content, tab2_vp, tab2_init_follow] = read(&mut context);
    assert!((tab2_init + tab2_vp - tab2_content).abs() <= 1., "first visit to tab 2 must start at bottom");
    assert_eq!(tab2_init_follow, 1.);
    wheel(&mut context, 450.);
    let [tab2_saved, _, _, _] = read(&mut context);

    // 3. Returning to Tab 1 must restore Tab 1's exact saved offset (even across >4 KiB async re-parse).
    context.simulate_keystrokes("1");
    settle(&mut context);
    let [tab1_restored, _, _, tab1_follow] = read(&mut context);
    assert!(
        (tab1_restored - tab1_saved).abs() <= 1.,
        "tab 1 must restore its original scroll offset: expected {tab1_saved}, got {tab1_restored}"
    );
    assert_eq!(tab1_follow, 0.);

    // 4. Returning to Tab 2 must restore Tab 2's exact saved offset too.
    context.simulate_keystrokes("2");
    settle(&mut context);
    let [tab2_restored, _, _, tab2_follow] = read(&mut context);
    assert!(
        (tab2_restored - tab2_saved).abs() <= 1.,
        "tab 2 must restore its original scroll offset: expected {tab2_saved}, got {tab2_restored}"
    );
    assert_eq!(tab2_follow, 0.);

    // 5. Scrolling Tab 1 all the way back to the bottom, then switching away and back, keeps Tab 1 at the bottom.
    context.simulate_keystrokes("1");
    settle(&mut context);
    wheel(&mut context, -20000.);
    context.simulate_keystrokes("2");
    settle(&mut context);
    context.simulate_keystrokes("1");
    settle(&mut context);
    let [tab1_bottom, tab1_c2, tab1_v2, tab1_bottom_follow] = read(&mut context);
    assert!(
        (tab1_bottom + tab1_v2 - tab1_c2).abs() <= 1.,
        "tab 1 scrolled back to bottom must stay at bottom after switching away and back: off={tab1_bottom}, vp={tab1_v2}, content={tab1_c2}"
    );
    assert_eq!(tab1_bottom_follow, 1.);
}

#[gpui::test]
fn settings_machines_shows_wsl_distros_on_windows(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut p = props();
    p["section"] = json!("machines");
    let mut values = fixture(true, p, updates("current", "current"));
    values.insert("unavailableLayoutOptions".into(), json!({}));
    values.get_mut("window").unwrap()["platform"] = json!("windows");
    let calls = Rc::new(RefCell::new(Calls::default()));
    let policy = Policy::new().with_host_module(module(values, calls.clone())).unwrap();
    let root = staged.wrapper(
        "frame/settings",
        "this.picking = 'wsl'; cx.spawn(async (cx) => { await this.loadMachines(); this.selectWsl('Debian', cx); });",
    );
    let window = cx.add_window(|_, _| Empty);
    let mut session = window
        .update(cx, |_, window, cx| {
            DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), root, policy, window, cx).unwrap()
        })
        .unwrap();
    cx.run_until_parked();
    let tree = window
        .update(cx, |_, window, cx| {
            let tree = session.describe(window, cx).unwrap();
            window.remove_window();
            tree
        })
        .unwrap();
    assert!(calls.borrow().unexpected.is_empty(), "{:?}", calls.borrow().unexpected);
    assert!(tree.contains("st-wsl-button"), "WSL dropdown button must render on This computer: {tree}");
    // The hint only appears once settings.json accepted the choice (save sets person.wsl).
    assert!(tree.contains("Restart to switch to Debian"), "the chosen distro must be saved and offered a restart: {tree}");

    assert!(tree.contains("st-wsl-restart"), "the pending choice must offer Restart: {tree}");

    // Opening the dropdown lists Windows, Ubuntu, and Debian (excluding docker-desktop).
    let mut p3 = props();
    p3["section"] = json!("machines");
    let mut values3 = fixture(true, p3, updates("current", "current"));
    values3.insert("unavailableLayoutOptions".into(), json!({}));
    values3.get_mut("window").unwrap()["platform"] = json!("windows");
    let calls3 = Rc::new(RefCell::new(Calls::default()));
    let policy3 = Policy::new().with_host_module(module(values3, calls3.clone())).unwrap();
    let root3 = staged.wrapper("frame/settings", "this.picking = 'wsl';");
    let window3 = cx.add_window(|_, _| Empty);
    let mut session3 = window3
        .update(cx, |_, window, cx| {
            DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), root3, policy3, window, cx).unwrap()
        })
        .unwrap();
    cx.run_until_parked();
    let tree3 = window3
        .update(cx, |_, window, cx| {
            let tree = session3.describe(window, cx).unwrap();
            window.remove_window();
            tree
        })
        .unwrap();
    assert!(calls3.borrow().unexpected.is_empty(), "{:?}", calls3.borrow().unexpected);
    assert!(
        tree3.contains("Popup \"st-wsl-popover\"") && tree3.contains("@trigger") && tree3.contains("@content"),
        "dropdown must open in an anchored Popup attached to its trigger button: {tree3}"
    );
    assert!(tree3.contains("st-wsl-list"), "dropdown list must render when picking='wsl': {tree3}");
    let list_line = tree3.lines().find(|l| l.contains("st-wsl-list")).unwrap();
    assert!(!list_line.contains(".w_full"), "dropdown popover must not stretch w_full: {list_line}");
    assert!(tree3.contains("st-wsl-windows"), "Windows option must render: {tree3}");
    assert!(tree3.contains("st-wsl-Ubuntu") && tree3.contains("Ubuntu (WSL)"), "Ubuntu (WSL) option must render: {tree3}");
    assert!(tree3.contains("st-wsl-Debian") && tree3.contains("Debian (WSL)"), "Debian (WSL) option must render: {tree3}");
    assert!(!tree3.contains("docker-desktop"), "docker-desktop must be filtered out: {tree3}");

    // A saved but not yet applied choice keeps the picker and the active connection visible.
    let mut p4 = props();
    p4["section"] = json!("machines");
    let mut values4 = fixture(true, p4, updates("current", "current"));
    values4.get_mut("window").unwrap()["platform"] = json!("windows");
    let tree4 = describe_with_values(
        cx,
        &staged,
        "frame/settings",
        values4,
        Some("this.wslDistros = ['Ubuntu']; this.person.wsl = 'Ubuntu';"),
    )
    .unwrap();
    assert!(tree4.contains("Restart to switch to Ubuntu"), "pending distro must be explicit: {tree4}");
    assert!(tree4.contains("st-wsl-button") && tree4.contains("Ubuntu (WSL)"), "selector must show the saved choice: {tree4}");
    assert!(tree4.contains("Connected · hc"), "active connection must remain visible: {tree4}");
    let mut local_lines = tree4.lines().skip_while(|line| !line.contains("st-local-machine"));
    let local_row = local_lines.next().expect("This computer row");
    let indent = local_row.len() - local_row.trim_start().len();
    let local = local_lines.take_while(|line| line.len() - line.trim_start().len() > indent).collect::<Vec<_>>().join("\n");
    assert!(local.contains(".w[Number(7.0)] .h[Number(7.0)]"), "This computer's status dot must remain visible: {local}");
}

#[gpui::test]
fn settings_wsl_list_error_keeps_selected_or_active_picker(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    for active in [false, true] {
        let mut p = props();
        p["section"] = json!("machines");
        let mut values = fixture(true, p, updates("current", "current"));
        values.get_mut("window").unwrap()["platform"] = json!("windows");
        values.get_mut("settings").unwrap()["wsl"] = if active { json!("Ubuntu") } else { Value::Null };
        let setup = format!("this.wslDistros = []; this.person.wsl = {}; this.wslListError = \"Couldn't list WSL distros: unavailable\";", if active { "null" } else { "'Ubuntu'" });
        let tree = describe_with_values(cx, &staged, "frame/settings", values, Some(&setup)).unwrap();
        assert!(tree.contains("Couldn't list WSL distros: unavailable"), "list failure must be visible: {tree}");
        assert!(tree.contains("st-wsl-button"), "selected or active WSL must keep the picker: {tree}");
    }
}

#[gpui::test]
fn settings_wsl_distinguishes_active_and_pending_distros(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let mut p = props();
    p["section"] = json!("machines");
    let mut values = fixture(true, p, updates("current", "current"));
    values.get_mut("window").unwrap()["platform"] = json!("windows");
    values.get_mut("settings").unwrap()["wsl"] = json!("Ubuntu");
    values.get_mut("updates").unwrap()["core"]["version"] = Value::Null;
    let tree = describe_with_values(
        cx,
        &staged,
        "frame/settings",
        values,
        Some("this.wslDistros = ['Ubuntu', 'Debian']; this.person.wsl = 'Debian';"),
    ).unwrap();
    assert!(tree.contains("WSL (Ubuntu)"), "active distro remains Ubuntu until restart: {tree}");
    assert!(tree.contains("Restart to switch to Debian"), "pending distro must be explicit even before core version arrives: {tree}");
    assert!(tree.contains("st-wsl-restart"), "restart must not depend on the core version check: {tree}");
}

#[gpui::test]
fn status_bar_counts_agents_in_the_singular_and_the_plural(cx: &mut TestAppContext) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let agent = |n: u32| json!({"address":format!("t{n}"),"pane":format!("p{n}"),"space":"s1","space_name":"Local","tab":"tab1","tab_index":1,"tab_name":"Build","status":"blocked","app":"pi","program":null,"title":"Build","seq":n,"focused":n==1});

    let mut one = fixture(true, props(), updates("current", "current"));
    one.insert("agents".into(), json!([agent(1)]));
    let tree = describe_with_values(cx, &staged, "mods/workspace-status", one, None).unwrap();
    assert!(tree.contains("1 agent") && !tree.contains("1 agents"), "one agent is singular: {tree}");
    assert!(tree.contains("1 needs you"), "one blocked agent needs you: {tree}");

    let mut two = fixture(true, props(), updates("current", "current"));
    two.insert("agents".into(), json!([agent(1), agent(2)]));
    let tree = describe_with_values(cx, &staged, "mods/workspace-status", two, None).unwrap();
    assert!(tree.contains("2 agents"), "two agents are plural: {tree}");
    assert!(tree.contains("2 need you") && !tree.contains("2 needs you"), "two blocked agents need you: {tree}");
}
