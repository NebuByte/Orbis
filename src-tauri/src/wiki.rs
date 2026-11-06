//! The search board's one look online: the Wikipedia article whose title is what you searched for. Asked only
//! when you open the board (never while typing), and it can be switched off on the board itself. The search
//! words go to Wikipedia and nowhere else.

use serde::Serialize;
use std::time::Duration;

#[derive(Serialize)]
pub struct Wiki {
    title: String,
    description: String,
    extract: String,
    url: String,
    /// the article's picture as a data URL ("" when it has none)
    image: String,
}

/// The article for q, or nothing when no article's title holds all of its words (most searches for your own
/// files have none, and an unrelated article would be worse than no article).
#[tauri::command]
pub async fn wiki_lookup(q: String) -> Option<Wiki> {
    tauri::async_runtime::spawn_blocking(move || lookup(&q)).await.ok().flatten()
}

fn agent() -> ureq::Agent {
    // Wikipedia asks every program to say what it is
    let mut b = ureq::AgentBuilder::new().timeout(Duration::from_secs(8)).user_agent("Orbis/1.0 (https://github.com/NebuByte/Orbis)").try_proxy_from_env(true);
    if let Ok(tls) = native_tls::TlsConnector::new() {
        b = b.tls_connector(std::sync::Arc::new(tls));
    }
    b.build()
}

fn lookup(q: &str) -> Option<Wiki> {
    let q = q.trim();
    if q.chars().filter(|c| c.is_alphanumeric()).count() < 3 {
        return None;
    }
    let lang = if q.chars().any(|c| ('\u{600}'..='\u{6ff}').contains(&c)) { "ar" } else { "en" };
    let agent = agent();
    let found: serde_json::Value = agent.get(&format!("https://{lang}.wikipedia.org/w/rest.php/v1/search/page")).query("q", q).query("limit", "5").call().ok()?.into_json().ok()?;
    let page = found["pages"].as_array()?.iter().find(|p| p["title"].as_str().is_some_and(|t| fits(q, t)))?;
    let key: String = page["key"].as_str()?.bytes().map(|c| if c.is_ascii_alphanumeric() || b"_-.()".contains(&c) { (c as char).to_string() } else { format!("%{c:02X}") }).collect();
    let s: serde_json::Value = agent.get(&format!("https://{lang}.wikipedia.org/api/rest_v1/page/summary/{key}")).call().ok()?.into_json().ok()?;
    if s["type"].as_str() == Some("disambiguation") {
        return None;
    }
    let text = |k: &str| s[k].as_str().unwrap_or("").to_string();
    Some(Wiki {
        title: text("title"),
        description: text("description"),
        extract: text("extract"),
        url: s["content_urls"]["desktop"]["page"].as_str().unwrap_or("").into(),
        image: s["thumbnail"]["source"].as_str().map(|u| picture(&agent, u)).unwrap_or_default(),
    })
}

/// Every word of the search is a word of the title.
fn fits(q: &str, title: &str) -> bool {
    let words = |s: &str| s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect::<Vec<_>>();
    let t = words(title);
    let want = words(q);
    !want.is_empty() && want.iter().all(|w| t.contains(w))
}

/// The summary's thumbnail is small: a larger standard size of it when there is one, else the thumbnail.
fn picture(agent: &ureq::Agent, url: &str) -> String {
    use base64::Engine;
    let sized = |w: u32| -> Option<String> {
        let (head, tail) = url.rsplit_once('/')?;
        let (_, name) = tail.split_once("px-")?;
        Some(format!("{head}/{w}px-{name}"))
    };
    for u in [sized(960), sized(500), Some(url.to_string())].into_iter().flatten() {
        if let Ok(r) = agent.get(&u).call() {
            let kind = r.content_type().to_string();
            let mut bytes = Vec::new();
            if kind.starts_with("image/") && std::io::Read::read_to_end(&mut std::io::Read::take(r.into_reader(), 6 << 20), &mut bytes).is_ok() && !bytes.is_empty() {
                return format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
            }
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::fits;
    #[test]
    fn only_a_title_with_all_the_words() {
        assert!(fits("black hole", "Black hole"));
        assert!(fits("mesopotamia", "Mesopotamia"));
        assert!(fits("iron man 2", "Iron Man 2"));
        assert!(!fits("invoice 2024 march", "March 2024"));
        assert!(!fits("my tax files", "Tax"));
        assert!(!fits("!!!", "Anything"));
    }
}
