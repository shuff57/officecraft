//! The optional hosted account. The editor keeps using the same browser file handles.

use std::cell::{Cell, RefCell};

use eframe::egui;
use wasm_bindgen::JsCast as _;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_futures::{JsFuture, spawn_local};

enum Account {
    Guest,
    SignedIn(String),
}

thread_local! {
    static ACCOUNT: RefCell<Option<Account>> = const { RefCell::new(None) };
    static REQUEST: Cell<u32> = const { Cell::new(0) };
}

pub(super) fn init(ctx: &egui::Context) {
    let Some(window) = web_sys::window() else { return };
    if window.location().origin().as_deref() != Ok("https://officecraft.lefthanddev.com") {
        return;
    }
    refresh(window.clone(), ctx.clone());
    let ctx = ctx.clone();
    let on_focus = Closure::<dyn FnMut()>::new(move || {
        if let Some(window) = web_sys::window() {
            refresh(window, ctx.clone());
        }
    });
    if window.add_event_listener_with_callback("focus", on_focus.as_ref().unchecked_ref()).is_ok() {
        on_focus.forget();
    }
}

fn refresh(window: web_sys::Window, ctx: egui::Context) {
    let request = REQUEST.with(|sequence| {
        let next = sequence.get().wrapping_add(1);
        sequence.set(next);
        next
    });
    spawn_local(async move {
        let account = read(window).await;
        if REQUEST.with(Cell::get) == request {
            ACCOUNT.with(|status| *status.borrow_mut() = account);
            ctx.request_repaint();
        }
    });
}

async fn read(window: web_sys::Window) -> Option<Account> {
    let response: web_sys::Response = JsFuture::from(window.fetch_with_str("/account/session"))
        .await.ok()?.dyn_into().ok()?;
    if !response.ok() {
        return None;
    }
    let payload = JsFuture::from(response.json().ok()?).await.ok()?;
    if js_sys::Reflect::get(&payload, &"available".into()).ok()?.as_bool() != Some(true) {
        return None;
    }
    Some(match js_sys::Reflect::get(&payload, &"email".into()).ok()?.as_string() {
        Some(email) => Account::SignedIn(email),
        None => Account::Guest,
    })
}

pub(crate) fn button(ui: &mut egui::Ui) {
    ACCOUNT.with(|account| {
        let account = account.borrow();
        let Some(account) = account.as_ref() else { return };
        let (label, hint) = match account {
            Account::Guest => ("Sign in", "Sign in with LeftHandDev in a new tab"),
            Account::SignedIn(email) => ("Account", email.as_str()),
        };
        if ui.button(label).on_hover_text(hint).clicked() {
            ui.ctx().open_url(egui::OpenUrl::new_tab("/account"));
        }
    });
}
