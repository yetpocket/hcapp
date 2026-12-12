//! Windows: overlays a mod opens with `kind: "window"`. They stay until
//! closed, move where they're dropped (a press anywhere the mod doesn't keep
//! for itself drags), and the one pressed last is on top. With a `key` a
//! window remembers its spot, and opening that key again replaces it; with
//! `keep` it also reopens on the next start, in the layout that opened it.
//! A layout switch closes them (they belong to their layout, like its mods).
//! A resizable dialog (`resizable: true`) is dragged bigger from its
//! bottom-right corner, and with a `key` opens at the size it was last
//! dragged to; sizes live next to spots in windows.json.

use super::*;

/// How far the pointer moves before a press becomes a drag.
const DRAG_START: f32 = 4.0;
/// How much of a window stays on screen however far it's dragged, px.
const KEEP_SHOWN: f32 = 48.0;
/// The smallest a dialog dragged from its corner gets, in script px.
const MIN_DIALOG: Size<f32> = Size { width: 300.0, height: 220.0 };
/// How far the resize grip reaches into a dialog's corner, px.
const GRIP: f32 = 16.0;

/// A press on an overlay's resize corner: its size when the press began and
/// where the pointer was, so the corner follows the pointer.
pub(super) struct OverlayDrag {
    pub(super) id: String,
    /// The overlay's size (script px) when the press began.
    start: Size<f32>,
    down: Point<Pixels>,
}

pub struct WinDrag {
    pub id: String,
    /// The pointer's offset from the window's top left.
    grab: Point<Pixels>,
    down: Point<Pixels>,
    pointer: Point<Pixels>,
    moving: bool,
}

// ---- windows.json: spots by key, and the kept windows of each layout

fn path() -> PathBuf {
    file("windows.json")
}

fn read() -> Value {
    std::fs::read_to_string(path()).ok().and_then(|s| serde_json::from_str(&s).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

fn edit(f: impl FnOnce(&mut Value)) {
    let mut v = read();
    f(&mut v);
    if let Ok(s) = serde_json::to_string_pretty(&v) {
        let _ = crate::persist::write_atomic(&path(), s + "\n");
    }
}

pub fn place_of(key: &str) -> Option<Point<Pixels>> {
    let p = read().get("places")?.get(key)?.as_array()?.clone();
    Some(point(px(p.first()?.as_f64()? as f32), px(p.get(1)?.as_f64()? as f32)))
}

fn remember(key: &str, at: Point<Pixels>) {
    edit(|v| v["places"][key] = json!([f32::from(at.x).round(), f32::from(at.y).round()]));
}

/// A dialog's or window's size, in the script's pixels, as it was last dragged to.
pub fn size_of(key: &str) -> Option<Size<f32>> {
    let s = read().get("sizes")?.get(key)?.as_array()?.clone();
    let w = s.first()?.as_f64()? as f32;
    let h = s.get(1)?.as_f64()? as f32;
    (w > 0.0 && h > 0.0).then(|| size(w, h))
}

/// Remembers a dialog's or window's dragged size under its key.
pub fn remember_size(key: &str, size: Size<f32>) {
    edit(|v| v["sizes"][key] = json!([size.width.round(), size.height.round()]));
}

pub fn keep(layout: &str, key: &str, spec: &Value) {
    edit(|v| v["kept"][layout][key] = spec.clone());
}

pub fn forget(layout: &str, key: &str) {
    if read().get("kept").and_then(|k| k.get(layout)).and_then(|l| l.get(key)).is_none() {
        return;
    }
    edit(|v| {
        if let Some(l) = v["kept"].get_mut(layout).and_then(Value::as_object_mut) {
            l.remove(key);
        }
    });
}

fn kept(layout: &str) -> Vec<Value> {
    read().get("kept").and_then(|k| k.get(layout)).and_then(Value::as_object).map(|l| l.values().cloned().collect()).unwrap_or_default()
}

impl AppWindow {
    /// The windows a layout keeps, reopened (at start, or on switching to it).
    pub(super) fn open_kept_windows(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for spec in kept(&self.layout_name) {
            self.open_overlay(mods::new_overlay_id(), spec, window, cx);
        }
    }

    /// Leaving a layout: its windows close (the kept ones come back with it).
    pub(super) fn close_windows(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // The layout's windows go with it; the app's own (What's new) stay.
        let ids: Vec<String> = self.overlays.iter().filter(|o| o.kind == OverlayKind::Window && !o.frame).map(|o| o.id.clone()).collect();
        for id in ids {
            self.remove_overlay(&id, window, cx);
        }
    }

    /// A window at its spot: where it was dropped, else centered once its size
    /// is known (it stays invisible until then), always partly on screen.
    pub(super) fn render_window(&self, o: &Overlay, body: Stateful<Div>, viewport: Size<Pixels>, cx: &mut Context<Self>) -> AnyElement {
        let measured = self.bounds.borrow().get(&o.slot).map(|b| b.size);
        let size = measured.unwrap_or_default();
        let at = match (&self.win_drag, o.place) {
            (Some(d), _) if d.id == o.id && d.moving => d.pointer - d.grab,
            (_, Some(p)) => p,
            _ => point((viewport.width - size.width) / 2.0, (viewport.height - size.height) / 2.0),
        };
        let keep = px(KEEP_SHOWN);
        let x = at.x.min(viewport.width - keep).max(keep - size.width);
        let y = at.y.min(viewport.height - keep).max(px(0.0));
        let measure = {
            let (bounds, slot, known) = (self.bounds.clone(), o.slot.clone(), measured.is_some());
            canvas(
                move |b, window, _| {
                    if !known {
                        window.request_animation_frame();
                    }
                    bounds.borrow_mut().insert(slot, b);
                },
                |_, _, _, _| {},
            )
            .absolute()
            .size_full()
        };
        let (raise, press) = (o.id.clone(), o.id.clone());
        let body = body
            .relative()
            .child(measure)
            // Pressed anywhere, even on the mod's own controls: to the front.
            .capture_any_mouse_down(cx.listener(move |this, _, _, cx| this.raise_window(&raise, cx)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    this.window_press(&press, ev.position, cx);
                }),
            );
        div().absolute().left(x).top(y).when(measured.is_none(), |d| d.opacity(0.0)).child(body).into_any_element()
    }

    fn raise_window(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(i) = self.overlays.iter().position(|o| o.id == id) else { return };
        if i + 1 < self.overlays.len() {
            let o = self.overlays.remove(i);
            self.overlays.push(o);
            cx.notify();
        }
    }

    fn window_press(&mut self, id: &str, at: Point<Pixels>, cx: &mut Context<Self>) {
        // A terminal in the window keeps its presses (selecting text).
        let on_terminal = self.overlays.iter().find(|o| o.id == id).and_then(|o| o.layout.as_ref()).is_some_and(|l| {
            let bounds = self.bounds.borrow();
            l.visible_blocks().iter().any(|n| matches!(n.content(), Some(Content::Terminal { .. })) && bounds.get(&n.id).is_some_and(|b| b.contains(&at)))
        });
        if on_terminal {
            return;
        }
        let Some(b) = self.bounds.borrow().get(&format!("overlay:{id}")).copied() else { return };
        self.win_drag = Some(WinDrag { id: id.to_owned(), grab: at - b.origin, down: at, pointer: at, moving: false });
        cx.notify();
    }

    fn window_move(&mut self, at: Point<Pixels>, pressed: bool, cx: &mut Context<Self>) {
        let Some(d) = &mut self.win_drag else { return };
        if !pressed {
            self.win_drag = None;
            cx.notify();
            return;
        }
        d.pointer = at;
        let dist = f32::from((at.x - d.down.x).abs()).max(f32::from((at.y - d.down.y).abs()));
        if d.moving || dist >= DRAG_START {
            d.moving = true;
            cx.notify();
        }
    }

    /// Ends a press: a drag leaves the window there (and remembers it under its
    /// key); returns true so the release doesn't also click what's under it.
    fn window_release(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(d) = self.win_drag.take() else { return false };
        cx.notify();
        if !d.moving {
            return false;
        }
        let at = d.pointer - d.grab;
        if let Some(o) = self.overlays.iter_mut().find(|o| o.id == d.id) {
            o.place = Some(at);
            if let Some(k) = &o.key {
                remember(k, at);
            }
        }
        true
    }

    /// While a window is pressed: follows the pointer anywhere in the app.
    pub(super) fn window_tracker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.win_drag.as_ref()?;
        let this = cx.entity().downgrade();
        Some(
            canvas(
                |_, _, _| {},
                move |_, _, window, _| {
                    let t = this.clone();
                    window.on_mouse_event(move |ev: &MouseMoveEvent, phase, _, cx| {
                        if phase == DispatchPhase::Capture {
                            let _ = t.update(cx, |this, cx| this.window_move(ev.position, ev.pressed_button == Some(MouseButton::Left), cx));
                        }
                    });
                    let t = this.clone();
                    window.on_mouse_event(move |ev: &MouseUpEvent, phase, _, cx| {
                        if phase == DispatchPhase::Capture && ev.button == MouseButton::Left && t.update(cx, |this, cx| this.window_release(cx)).unwrap_or(false) {
                            cx.stop_propagation();
                        }
                    });
                },
            )
            .absolute()
            .size_full()
            .into_any_element(),
        )
    }

    /// The corner grip that makes a resizable dialog bigger (drawn last, over
    /// the mod's own content).
    pub(super) fn resize_grip(&self, o: &Overlay, cx: &mut Context<Self>) -> AnyElement {
        let id = o.id.clone();
        let selector = format!("ov-grip-{}", o.id);
        div()
            .id(SharedString::from(selector.clone()))
            .debug_selector(move || selector.clone())
            .absolute()
            .bottom_0()
            .right_0()
            .size(settings::z(GRIP))
            .cursor(CursorStyle::ResizeUpLeftDownRight)
            .child(div().absolute().bottom(settings::z(4.0)).right(settings::z(4.0)).size(settings::z(6.0)).border_r_2().border_b_2().border_color(c("muted")))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    this.resize_press(&id, ev.position, cx);
                }),
            )
            .into_any_element()
    }

    pub(super) fn resize_press(&mut self, id: &str, at: Point<Pixels>, cx: &mut Context<Self>) {
        let Some(o) = self.overlays.iter().find(|o| o.id == id && o.resizable) else { return };
        self.overlay_drag = Some(OverlayDrag { id: id.to_owned(), start: o.size, down: at });
        cx.notify();
    }

    pub(super) fn resize_move(&mut self, at: Point<Pixels>, pressed: bool, viewport: Size<Pixels>, cx: &mut Context<Self>) {
        let Some(d) = &mut self.overlay_drag else { return };
        if !pressed {
            self.overlay_drag = None;
            cx.notify();
            return;
        }
        let zoom = settings::zoom();
        let room = Size { width: f32::from(viewport.width) / zoom, height: f32::from(viewport.height) / zoom };
        // The dialog stays centered, so both sides grow: twice the pointer's
        // travel keeps the corner under it.
        let delta = Size { width: f32::from(at.x - d.down.x) / zoom * 2.0, height: f32::from(at.y - d.down.y) / zoom * 2.0 };
        let size = Size {
            width: (d.start.width + delta.width).clamp(MIN_DIALOG.width, (room.width - 16.0).max(MIN_DIALOG.width)),
            height: (d.start.height + delta.height).clamp(MIN_DIALOG.height, (room.height - 16.0).max(MIN_DIALOG.height)),
        };
        if let Some(o) = self.overlays.iter_mut().find(|o| o.id == d.id) {
            o.size = size;
        }
        cx.notify();
    }

    /// Ends a resize: the dialog keeps its new size (and remembers it under
    /// its key); returns true so the release doesn't also click what's under it.
    pub(super) fn resize_release(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(d) = self.overlay_drag.take() else { return false };
        if let Some(o) = self.overlays.iter().find(|o| o.id == d.id)
            && let Some(k) = &o.key
        {
            remember_size(k, o.size);
        }
        cx.notify();
        true
    }

    /// While a dialog's corner is pressed: the corner follows the pointer
    /// anywhere in the app.
    pub(super) fn resize_tracker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.overlay_drag.as_ref()?;
        let this = cx.entity().downgrade();
        Some(
            canvas(
                |_, _, _| {},
                move |_, _, window, _| {
                    let t = this.clone();
                    window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, cx| {
                        if phase == DispatchPhase::Capture {
                            let viewport = window.viewport_size();
                            let _ = t.update(cx, |this, cx| this.resize_move(ev.position, ev.pressed_button == Some(MouseButton::Left), viewport, cx));
                        }
                    });
                    let t = this.clone();
                    window.on_mouse_event(move |ev: &MouseUpEvent, phase, _, cx| {
                        if phase == DispatchPhase::Capture && ev.button == MouseButton::Left && t.update(cx, |this, cx| this.resize_release(cx)).unwrap_or(false) {
                            cx.stop_propagation();
                        }
                    });
                },
            )
            .absolute()
            .size_full()
            .into_any_element(),
        )
    }
}
