//! The signed-in account's profile and its channels (Aeri-style, ported from
//! `ytm-rs/src/ytm.rs` `account()` / `channels()` / `parse_channels`).
//!
//! - `account/account_menu` as the current session (brand channel included)
//!   gives the active header: name, handle/byline, avatar photo.
//! - `account/accounts_list` asked as the Google account itself
//!   (`session.on_channel(None)`) lists its own channel plus the brand
//!   channels it manages; other Google accounts signed in in the same
//!   browser, and their brand channels, are left out.
//!
//! A failing accounts list never fails the whole profile: channels just come
//! back empty.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{AccountChannel, AccountInfo};
use crate::youtube::parse;
use crate::youtube::session::Session;

/// The signed-in profile. No session → `signed_in: false`, everything else
/// empty (not an error).
pub async fn account(client: &InnertubeClient, session: Option<&Session>) -> Result<AccountInfo, YtError> {
    let Some(session) = session else {
        return Ok(AccountInfo::default());
    };
    // The channel list is asked as the Google account, so a brand channel
    // that no longer works can't hide it. The two calls are independent:
    // ask at once. Semantics are unchanged — a failing menu is still the
    // error reported, a failing list still only leaves channels empty.
    let as_google = session.on_channel(None);
    let (menu, list) = tokio::join!(
        client.call(&WEB, "account/account_menu", json!({}), Some(session)),
        client.call(&WEB, "account/accounts_list", json!({}), Some(&as_google)),
    );
    let resp = menu?;
    let mut info = parse_account_header(&resp);
    match list {
        Ok(list_resp) => info.channels = parse_channels(&list_resp, session.channel()),
        Err(e) => log::warn!("accounts list failed, profile without channels: {e}"),
    }

    // Fill anything the header didn't give from the selected channel.
    if let Some(selected) = info.channels.iter().find(|c| c.selected) {
        if info.name.is_none() {
            info.name = Some(selected.name.clone());
        }
        if info.handle.is_none() {
            info.handle = selected.handle.clone();
        }
        if info.photo.is_none() {
            info.photo = selected.photo.clone();
        }
    }
    Ok(info)
}

/// Parses the `activeAccountHeaderRenderer` of an `account/account_menu`
/// response. A missing header still counts as signed in, with empty fields.
pub fn parse_account_header(resp: &Value) -> AccountInfo {
    let mut info = AccountInfo { signed_in: true, ..Default::default() };
    let Some(h) = find_key(resp, "activeAccountHeaderRenderer") else {
        return info;
    };
    info.name = plain(&h["accountName"]);
    let byline = plain(&h["accountByline"]);
    let channel_handle = plain(&h["channelHandle"]);
    info.handle = channel_handle
        .filter(|s| s.starts_with('@'))
        .or_else(|| byline.clone().filter(|b| b.starts_with('@')));
    // A byline that isn't a handle but carries an @ is the account email.
    info.email = plain(&h["accountEmail"])
        .or_else(|| plain(&h["email"]))
        .or_else(|| byline.filter(|b| !b.starts_with('@') && b.contains('@')));
    info.photo = photo_of(h);
    info.channel_id = plain(&h["channelId"])
        .or_else(|| plain(&h["browseId"]))
        .or_else(|| parse::first_string(h, "browseId"));
    info
}

/// The channels of an `account/accounts_list` response that belong to this
/// sign-in: its own first, then its brand channels. `current_page_id` is the
/// channel the session acts as (`None`: its own), used to mark `selected`.
///
/// Asked as the Google account, its own channel is the selected item without
/// a page id; other items without one are other Google accounts, which a page
/// id can't act as, and a brand channel goes with the account that manages
/// it. Nothing is guessed: without the selected own channel there's no list.
pub fn parse_channels(resp: &Value, current_page_id: Option<&str>) -> Vec<AccountChannel> {
    fn items<'a>(v: &'a Value, out: &mut Vec<&'a Value>) {
        match v {
            Value::Object(m) => m.iter().for_each(|(k, x)| if k == "accountItem" { out.push(x) } else { items(x, out) }),
            Value::Array(a) => a.iter().for_each(|x| items(x, out)),
            _ => {}
        }
    }
    let mut found = Vec::new();
    items(resp, &mut found);
    // (selected in the response, the sign-in the item belongs to, the channel)
    let listed: Vec<(bool, Option<String>, AccountChannel)> = found
        .into_iter()
        .filter_map(|i| {
            let tokens = i.pointer("/serviceEndpoint/selectActiveIdentityEndpoint/supportedTokens").and_then(Value::as_array).cloned().unwrap_or_default();
            // "<page>||<manager>" for a brand channel, "<account>||" for an account's own.
            let datasync = tokens.iter().find_map(|t| t["datasyncIdToken"]["datasyncIdToken"].as_str()).and_then(|d| d.split_once("||"));
            let page_id = tokens.iter().find_map(|t| t["pageIdToken"]["pageId"].as_str()).map(str::to_owned);
            let login = datasync.map(|(a, b)| if b.is_empty() { a } else { b }).filter(|l| !l.is_empty()).map(str::to_owned);
            let handle = plain(&i["channelHandle"]).or_else(|| plain(&i["accountByline"]).filter(|b| b.starts_with('@')));
            let has_channel = i["hasChannel"].as_bool().or_else(|| tokens.iter().find_map(|t| t["accountStateToken"]["hasChannel"].as_bool())).unwrap_or(true);
            let channel = AccountChannel {
                name: plain(&i["accountName"])?,
                handle,
                has_channel,
                selected: page_id.as_deref() == current_page_id,
                page_id,
                photo: photo_of(i),
            };
            Some((i["isSelected"].as_bool().unwrap_or(false), login, channel))
        })
        .collect();
    let Some(own) = listed.iter().position(|(sel, _, c)| *sel && c.page_id.is_none()) else {
        return Vec::new();
    };
    let login = listed[own].1.clone();
    let alone = listed.iter().filter(|(_, _, c)| c.page_id.is_none()).count() == 1;
    let mut out = vec![listed[own].2.clone()];
    for (_, l, c) in listed {
        let theirs = match (&login, &l) {
            (Some(own), Some(l)) => own == l,
            _ => alone,
        };
        if c.page_id.is_some() && theirs && !out.iter().any(|o| o.page_id == c.page_id) {
            out.push(c);
        }
    }
    out
}

/// The largest/last `accountPhoto` thumbnail URL of a header or account item.
fn photo_of(node: &Value) -> Option<String> {
    parse::thumbnails(&node["accountPhoto"]).last().map(|t| t.url.clone()).filter(|u| !u.is_empty())
}

/// Trimmed text of a text node, `None` when empty.
fn plain(node: &Value) -> Option<String> {
    let text = parse::runs_text(node);
    let text = text.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_owned())
    }
}

/// The first value under `key`, anywhere in `v`.
fn find_key<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Object(m) => m.get(key).or_else(|| m.values().find_map(|x| find_key(x, key))),
        Value::Array(a) => a.iter().find_map(|x| find_key(x, key)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn menu_fixture() -> Value {
        json!({"actions": [{"getMultiPageMenuAction": {"menu": {"multiPageMenuRenderer": {
            "header": {"activeAccountHeaderRenderer": {
                "accountName": {"runs": [{"text": "Ada Lovelace"}]},
                "accountByline": {"runs": [{"text": "@ada"}]},
                "accountPhoto": {"thumbnails": [
                    {"url": "//yt3/ada-88.jpg", "width": 88, "height": 88},
                    {"url": "https://yt3/ada-176.jpg", "width": 176, "height": 176}
                ]},
                "navigationEndpoint": {"browseEndpoint": {"browseId": "UCada"}}
            }},
            "sections": []
        }}}}]})
    }

    /// An `accountItem` as the account switcher lists it.
    fn account_item(name: &str, handle: Option<&str>, selected: bool, page: Option<&str>, datasync: &str) -> Value {
        let mut tokens = vec![json!({"accountStateToken": {"hasChannel": true}}), json!({"datasyncIdToken": {"datasyncIdToken": datasync}})];
        if let Some(p) = page {
            tokens.push(json!({"pageIdToken": {"pageId": p}}));
        }
        let mut item = json!({
            "accountName": {"runs": [{"text": name}]},
            "isSelected": selected,
            "accountPhoto": {"thumbnails": [{"url": format!("https://yt3/{name}.jpg"), "width": 88, "height": 88}]},
            "serviceEndpoint": {"selectActiveIdentityEndpoint": {"supportedTokens": tokens}},
        });
        if let Some(h) = handle {
            item["channelHandle"] = json!({"simpleText": h});
        }
        json!({"accountItem": item})
    }

    fn switcher(sections: Vec<Vec<Value>>) -> Value {
        let sections: Vec<Value> = sections
            .into_iter()
            .map(|items| json!({"accountSectionListRenderer": {"contents": [{"accountItemSectionRenderer": {"contents": items}}]}}))
            .collect();
        json!({"actions": [{"getMultiPageMenuAction": {"menu": {"multiPageMenuRenderer": {"sections": sections}}}}]})
    }

    fn switcher_fixture() -> Value {
        switcher(vec![
            vec![
                account_item("Ada", Some("@ada"), true, None, "111||"),
                account_item("Ada Records", Some("@adarecords"), false, Some("900"), "900||111"),
            ],
            // Another Google account signed in in the same browser, and its brand channel.
            vec![account_item("Bob", Some("@bob"), false, None, "222||"), account_item("Bob's Band", None, false, Some("902"), "902||222")],
        ])
    }

    #[test]
    fn menu_header_name_handle_photo_channel() {
        let info = parse_account_header(&menu_fixture());
        assert!(info.signed_in);
        assert_eq!(info.name.as_deref(), Some("Ada Lovelace"));
        assert_eq!(info.handle.as_deref(), Some("@ada"));
        assert_eq!(info.email, None);
        assert_eq!(info.photo.as_deref(), Some("https://yt3/ada-176.jpg"));
        assert_eq!(info.channel_id.as_deref(), Some("UCada"));
        assert!(info.channels.is_empty());
    }

    #[test]
    fn menu_header_email_byline_and_channel_handle() {
        let mut resp = menu_fixture();
        let header = &mut resp["actions"][0]["getMultiPageMenuAction"]["menu"]["multiPageMenuRenderer"]["header"]["activeAccountHeaderRenderer"];
        header["accountByline"] = json!({"runs": [{"text": "ada@example.com"}]});
        header["channelHandle"] = json!({"simpleText": "@adaofficial"});
        let info = parse_account_header(&resp);
        assert_eq!(info.handle.as_deref(), Some("@adaofficial"));
        assert_eq!(info.email.as_deref(), Some("ada@example.com"));
        // No header at all: still signed in, fields empty.
        let info = parse_account_header(&json!({"actions": []}));
        assert!(info.signed_in);
        assert_eq!(info.name, None);
    }

    #[test]
    fn channels_own_then_brand_other_account_excluded() {
        let list = parse_channels(&switcher_fixture(), None);
        let ids: Vec<_> = list.iter().map(|c| (c.name.as_str(), c.page_id.as_deref(), c.selected)).collect();
        assert_eq!(ids, [("Ada", None, true), ("Ada Records", Some("900"), false)]);
        assert_eq!(list[0].handle.as_deref(), Some("@ada"));
        assert_eq!(list[0].photo.as_deref(), Some("https://yt3/Ada.jpg"));
        assert!(list.iter().all(|c| c.has_channel));
        // Acting as the brand channel marks that one selected instead.
        let list = parse_channels(&switcher_fixture(), Some("900"));
        assert_eq!(list.iter().map(|c| c.selected).collect::<Vec<_>>(), [false, true]);
    }

    #[test]
    fn channels_without_own_selected_lists_nothing() {
        assert!(parse_channels(&json!({"actions": []}), None).is_empty());
        let only_brand = switcher(vec![vec![account_item("Ada Records", None, true, Some("900"), "900||111")]]);
        assert!(parse_channels(&only_brand, None).is_empty());
    }

    #[tokio::test]
    async fn account_calls_run_together_and_keep_failure_semantics() {
        use crate::youtube::innertube::test_server;
        use std::time::Duration;
        // Menu answers, the accounts list is refused: profile without
        // channels, not an error — as when the calls were serial.
        let menu_body = menu_fixture().to_string();
        let (origin, count) = test_server::serve_loop(Duration::from_millis(200), move |_, req| {
            if req.contains("account_menu") {
                test_server::json_response("200 OK", &menu_body, "")
            } else {
                test_server::json_response("403 Forbidden", r#"{"error":{}}"#, "")
            }
        })
        .await;
        let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        let session = Session::new("SID=a; SAPISID=k".into(), 0, None);
        let info = account(&client, Some(&session)).await.unwrap();
        assert_eq!(info.name.as_deref(), Some("Ada Lovelace"));
        assert!(info.channels.is_empty());
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 2);

        // A failing menu is still the reported error.
        let (origin, _) = test_server::serve_loop(Duration::ZERO, |_, req| {
            if req.contains("account_menu") {
                test_server::json_response("403 Forbidden", r#"{"error":{}}"#, "")
            } else {
                test_server::json_response("200 OK", r#"{"actions":[]}"#, "")
            }
        })
        .await;
        let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        let err = account(&client, Some(&session)).await.unwrap_err();
        assert!(matches!(err, YtError::Http(403, _)));
    }

    #[tokio::test]
    async fn account_without_session_is_signed_out_not_error() {
        let client = InnertubeClient::new(reqwest::Client::new());
        let info = account(&client, None).await.unwrap();
        assert!(!info.signed_in);
        assert_eq!(info.name, None);
        assert!(info.channels.is_empty());
    }
}
