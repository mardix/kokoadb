//! Axum handlers for gateway, ping, docs, and meta endpoints.

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, header::HeaderName},
    response::Html,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd, html};
use serde_json::json;
use std::{collections::HashMap, fs};

use crate::{
    api::dto::{GatewayRequest, GatewayResponse, NamespaceSelector},
    error::{AppError, AppResult},
    service::dispatcher,
    state::{AppState, SystemRequestKind},
};

pub async fn gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut request): Json<GatewayRequest>,
) -> AppResult<Json<GatewayResponse>> {
    validate_access_key(&state, &headers)?;
    normalize_request_operation_alias(&mut request)?;
    normalize_request_namespace(&mut request)?;
    let is_global_op = matches!(
        request.operation.as_str(),
        "list_commands"
            | "list_dbs"
            | "list_all_dbs"
            | "system_get_storage_info"
            | "cleanup_temp_artifacts"
            | "system_get_inventory"
            | "system_refresh_inventory"
            | "purge_system_db"
            | "system_get_db_status"
            | "system_snapshot_db_stats"
            | "system_query_db_stats"
            | "system_list_db_events"
            | "system_memory"
            | "get_system_stats"
    );
    let is_write = dispatcher::request_is_write(&request);
    let system_stats_guard = state.begin_system_request(if is_global_op {
        SystemRequestKind::Admin
    } else if is_write {
        SystemRequestKind::Write
    } else {
        SystemRequestKind::Read
    });
    let db_path = if is_global_op {
        request.db.take().unwrap_or_default()
    } else {
        request
            .db
            .take()
            .ok_or_else(|| AppError::BadRequest("db is required".to_string()))?
    };
    let stats_guard = if is_global_op {
        None
    } else {
        Some(state.begin_db_request(db_path.as_str(), is_write))
    };
    let result = dispatcher::dispatch_http(&state, &db_path, request).await.map(Json);
    if let Some(guard) = stats_guard {
        guard.finish(result.is_ok());
    }
    system_stats_guard.finish(result.is_ok());
    result
}

fn normalize_request_operation_alias(req: &mut GatewayRequest) -> AppResult<()> {
    let operation = req.operation.clone();
    if let Some((raw_op, raw_scope)) = operation.split_once("::") {
        let op = raw_op.trim();
        let scope = raw_scope.trim();
        if op.is_empty() {
            return Err(AppError::BadRequest(
                "operation shorthand must include an operation before '::'".to_string(),
            ));
        }
        if scope.is_empty() {
            return Err(AppError::BadRequest(
                "operation shorthand must include a namespace selector after '::'".to_string(),
            ));
        }
        if req.namespace.is_some() {
            return Err(AppError::BadRequest(
                "operation shorthand cannot be combined with top-level namespace".to_string(),
            ));
        }

        req.operation = op.to_string();
        if scope == "*" {
            req.namespace = Some(NamespaceSelector::One("*".to_string()));
        } else if scope.contains(',') {
            let namespaces = scope
                .split(',')
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>();
            if namespaces.is_empty() {
                return Err(AppError::BadRequest(
                    "operation shorthand namespace list cannot be empty".to_string(),
                ));
            }
            req.namespace = Some(NamespaceSelector::Many(namespaces));
        } else {
            req.namespace = Some(NamespaceSelector::One(scope.to_string()));
        }
    }

    Ok(())
}

fn normalize_request_namespace(req: &mut GatewayRequest) -> AppResult<()> {
    let Some(selector) = req.namespace.clone() else {
        return Ok(());
    };
    match selector {
        NamespaceSelector::Many(raw_list) => {
            if req
                .payload
                .collection
                .as_ref()
                .map(|value| !value.trim().is_empty())
                .unwrap_or(false)
            {
                return Err(AppError::BadRequest(
                    "namespace cannot be provided in both public and normalized request scope"
                        .to_string(),
                ));
            }
            let mut namespaces = raw_list
                .into_iter()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>();
            namespaces.sort();
            namespaces.dedup();
            if namespaces.is_empty() {
                return Err(AppError::BadRequest(
                    "namespace array cannot be empty".to_string(),
                ));
            }
            let has_star = namespaces.iter().any(|value| value == "*");
            if has_star && namespaces.len() > 1 {
                return Err(AppError::BadRequest(
                    "namespace array cannot include '*' with other values".to_string(),
                ));
            }
            if has_star {
                match req.payload.scope.as_deref() {
                    Some("namespace") => {
                        return Err(AppError::BadRequest(
                            "namespace='*' conflicts with payload.scope='namespace'".to_string(),
                        ));
                    }
                    Some("all") | None => req.payload.scope = Some("all".to_string()),
                    Some(other) => {
                        return Err(AppError::BadRequest(format!(
                            "invalid scope value: {other}"
                        )));
                    }
                }
                req.payload.namespaces = Some(vec!["*".to_string()]);
            } else {
                req.payload.namespaces = Some(namespaces);
            }
            req.payload.collection = None;
        }
        NamespaceSelector::One(ns) => {
            let ns = ns.trim().to_string();
            if ns.is_empty() {
                return Err(AppError::BadRequest(
                    "namespace cannot be empty".to_string(),
                ));
            }
            if req
                .payload
                .namespaces
                .as_ref()
                .map(|values| !values.is_empty())
                .unwrap_or(false)
            {
                return Err(AppError::BadRequest(
                    "namespace conflicts with payload.namespaces".to_string(),
                ));
            }
            if ns == "*" {
                match req.payload.scope.as_deref() {
                    Some("namespace") => {
                        return Err(AppError::BadRequest(
                            "namespace='*' conflicts with payload.scope='namespace'".to_string(),
                        ));
                    }
                    Some("all") | None => {
                        req.payload.scope = Some("all".to_string());
                    }
                    Some(other) => {
                        return Err(AppError::BadRequest(format!(
                            "invalid scope value: {other}"
                        )));
                    }
                }
                req.payload.collection = None;
                req.payload.namespaces = Some(vec!["*".to_string()]);
            } else if let Some(existing) = req
                .payload
                .collection
                .as_ref()
                .filter(|value| !value.trim().is_empty())
            {
                if existing != &ns {
                    return Err(AppError::BadRequest(
                        "namespace conflicts with the normalized request scope".to_string(),
                    ));
                }
            } else {
                req.payload.collection = Some(ns);
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_access_key(state: &AppState, headers: &HeaderMap) -> AppResult<()> {
    let Some(expected) = state.access_key.as_ref() else {
        return Ok(());
    };

    let header_name = HeaderName::from_static("x-access-key");
    let header_value = headers.get(&header_name).and_then(|v| v.to_str().ok());
    let basic_value = basic_auth_password(headers);
    let provided = header_value.or(basic_value.as_deref());

    let Some(provided) = provided else {
        return Err(AppError::Unauthorized(
            "missing X-Access-Key or HTTP Basic credentials".to_string(),
        ));
    };

    if constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
        Ok(())
    } else {
        Err(AppError::Unauthorized("invalid X-Access-Key".to_string()))
    }
}

fn basic_auth_password(headers: &HeaderMap) -> Option<String> {
    let encoded = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Basic ")?;
    let decoded = STANDARD.decode(encoded).ok()?;
    let decoded = std::str::from_utf8(&decoded).ok()?;
    decoded.split_once(':').and_then(|(username, password)| {
        matches!(username, "kokoadb" | "kongodb").then(|| password.to_string())
    })
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub async fn ping() -> Json<serde_json::Value> {
    Json(json!({
        "status": "ok",
        "service": "kokoadb",
        "version": env!("CARGO_PKG_VERSION")
    }))
}

#[derive(Debug)]
struct DocsHeading {
    level: HeadingLevel,
    title: String,
    id: String,
}

fn docs_markdown_options() -> Options {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_HEADING_ATTRIBUTES);
    options
}

fn render_docs_markdown(markdown: &str) -> (String, String) {
    let options = docs_markdown_options();
    let headings = collect_docs_headings(markdown, options);
    let toc = render_docs_toc(&headings);
    let mut heading_index = 0usize;
    let parser = Parser::new_ext(markdown, options).map(|event| match event {
        Event::Start(Tag::Heading {
            level,
            classes,
            attrs,
            ..
        }) => {
            let id = headings
                .get(heading_index)
                .map(|heading| heading.id.clone())
                .unwrap_or_else(|| format!("section-{}", heading_index + 1));
            heading_index += 1;
            Event::Start(Tag::Heading {
                level,
                id: Some(id.into()),
                classes,
                attrs,
            })
        }
        other => other,
    });
    let mut body = String::new();
    html::push_html(&mut body, parser);
    (body, toc)
}

fn collect_docs_headings(markdown: &str, options: Options) -> Vec<DocsHeading> {
    let mut headings = Vec::new();
    let mut current: Option<(HeadingLevel, Option<String>, String)> = None;
    let mut used_ids = HashMap::<String, usize>::new();

    for event in Parser::new_ext(markdown, options) {
        match event {
            Event::Start(Tag::Heading { level, id, .. }) => {
                current = Some((level, id.map(String::from), String::new()));
            }
            Event::Text(text) | Event::Code(text) => {
                if let Some((_, _, title)) = current.as_mut() {
                    title.push_str(&text);
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                if let Some((_, _, title)) = current.as_mut() {
                    title.push(' ');
                }
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((level, explicit_id, title)) = current.take() {
                    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
                    let fallback = format!("section-{}", headings.len() + 1);
                    let base_id = explicit_id
                        .filter(|id| !id.trim().is_empty())
                        .unwrap_or_else(|| slugify_docs_heading(&title, &fallback));
                    let count = used_ids.entry(base_id.clone()).or_insert(0);
                    *count += 1;
                    let id = if *count == 1 {
                        base_id
                    } else {
                        format!("{base_id}-{}", *count)
                    };
                    headings.push(DocsHeading { level, title, id });
                }
            }
            _ => {}
        }
    }
    headings
}

fn slugify_docs_heading(title: &str, fallback: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;
    for ch in title.chars() {
        if ch.is_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            for lower in ch.to_lowercase() {
                slug.push(lower);
            }
            pending_dash = false;
        } else if !slug.is_empty() {
            pending_dash = true;
        }
    }
    if slug.is_empty() {
        fallback.to_string()
    } else {
        slug
    }
}

fn render_docs_toc(headings: &[DocsHeading]) -> String {
    let headings = headings
        .iter()
        .filter(|heading| {
            matches!(
                heading.level,
                HeadingLevel::H2 | HeadingLevel::H3 | HeadingLevel::H4 | HeadingLevel::H5
            )
        })
        .collect::<Vec<_>>();
    let mut toc = String::new();
    let mut cursor = 0;
    render_docs_toc_level(&mut toc, &headings, &mut cursor, HeadingLevel::H1);
    toc
}

fn render_docs_toc_level(
    toc: &mut String,
    headings: &[&DocsHeading],
    cursor: &mut usize,
    parent_level: HeadingLevel,
) {
    toc.push_str("<ul class=\"toc-list\">");
    while let Some(heading) = headings.get(*cursor) {
        let level = heading.level as u8;
        if level <= parent_level as u8 {
            break;
        }
        *cursor += 1;
        let link = format!(
            "<a href=\"#{}\">{}</a>",
            escape_docs_html(&heading.id),
            escape_docs_html(&heading.title)
        );
        toc.push_str(&format!("<li class=\"toc-level-{level}\">"));
        if headings.get(*cursor).is_some_and(|next| next.level as u8 > level) {
            toc.push_str("<details><summary>");
            toc.push_str(&link);
            toc.push_str("</summary>");
            render_docs_toc_level(toc, headings, cursor, heading.level);
            toc.push_str("</details>");
        } else {
            toc.push_str(&link);
        }
        toc.push_str("</li>");
    }
    toc.push_str("</ul>");
}

fn escape_docs_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub async fn docs(State(state): State<AppState>) -> AppResult<Html<String>> {
    let md = fs::read_to_string(&state.docs_file).map_err(|e| {
        AppError::Internal(format!(
            "docs file read failed: path={} err={e}",
            state.docs_file
        ))
    })?;
    let (body, toc) = render_docs_markdown(&md);
    let version = env!("CARGO_PKG_VERSION");
    let toc_script = include_str!("docs_toc.js");
    let page = format!(
        r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KDB {version} Documentation</title>
  <style>
    * {{
      box-sizing: border-box;
    }}

    html {{
      scroll-behavior: smooth;
    }}

    @media (prefers-reduced-motion: reduce) {{
      html {{ scroll-behavior: auto; }}
    }}

    body {{
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
      line-height: 1.6;
      margin: 0;
      background: #f7f8fa;
      color: #1f2937;
      padding: 1rem;
    }}

    .docs-layout {{
      display: grid;
      grid-template-columns: 280px minmax(0, 1000px);
      align-items: start;
      gap: 1rem;
      max-width: 1300px;
      margin: 0 auto;
    }}

    .docs-sidebar {{
      position: sticky;
      top: 1rem;
      display: flex;
      flex-direction: column;
      height: calc(100vh - 2rem);
      overflow: hidden;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 12px;
      box-shadow: 0 1px 2px rgba(0,0,0,0.05);
    }}

    .docs-sidebar-header {{
      flex: 0 0 auto;
      padding: 1rem;
      border-bottom: 1px solid #e5e7eb;
    }}

    .docs-sidebar-title {{
      margin: 0;
      color: #082f49;
      font-size: 1rem;
      font-weight: 700;
      line-height: 1.2;
    }}

    .docs-sidebar-subtitle {{
      margin: 0.3rem 0 0;
      color: #64748b;
      font-size: 0.75rem;
      line-height: 1.4;
    }}

    .docs-version {{
      display: inline-flex;
      margin-top: 0.65rem;
      border: 1px solid #bae6fd;
      border-radius: 999px;
      background: #f0f9ff;
      padding: 0.15rem 0.5rem;
      color: #0369a1;
      font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.68rem;
      font-weight: 700;
      line-height: 1.4;
    }}

    .docs-toc {{
      min-height: 0;
      overflow-y: auto;
      padding: 0.6rem;
      scrollbar-color: #cbd5e1 transparent;
      scrollbar-width: thin;
    }}

    .docs-back-to-top {{
      align-self: flex-start;
      flex-shrink: 0;
      margin: auto 0.75rem 0.75rem;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      background: #fff;
      padding: 0.35rem 0.65rem;
      font-size: 0.78rem;
      font-weight: 600;
    }}

    .docs-search {{
      margin-top: 0.8rem;
    }}

    .docs-search label {{
      display: block;
      margin-bottom: 0.25rem;
      color: #334155;
      font-size: 0.75rem;
      font-weight: 600;
    }}

    .docs-search input {{
      width: 100%;
      padding: 0.45rem 0.55rem;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      background: #fff;
      color: #0f172a;
      font: inherit;
      font-size: 0.8rem;
    }}

    .docs-search input:focus-visible, .toc-list :focus-visible, .docs-back-to-top:focus-visible {{
      outline: 2px solid #0369a1;
      outline-offset: 1px;
    }}

    .docs-search-empty {{
      margin: 0.4rem 0.5rem;
      color: #475569;
      font-size: 0.8rem;
    }}

    .toc-list {{
      margin: 0;
      padding: 0;
      list-style: none;
    }}

    .toc-list li {{
      margin: 0;
    }}

    .toc-list .toc-list {{
      margin: 0.15rem 0 0.3rem 0.7rem;
      padding-left: 0.5rem;
      border-left: 1px solid #e2e8f0;
    }}

    .toc-list summary {{
      display: flex;
      align-items: center;
      cursor: pointer;
      border-radius: 6px;
      list-style: none;
    }}

    .toc-list summary::-webkit-details-marker {{ display: none; }}

    .toc-list summary::before {{
      content: "";
      width: 0.38rem;
      height: 0.38rem;
      margin-left: 0.5rem;
      flex-shrink: 0;
      border: solid #64748b;
      border-width: 0 1.5px 1.5px 0;
      transform: rotate(-45deg);
    }}

    .toc-list details[open] > summary::before {{ transform: rotate(45deg); }}

    .toc-list a {{
      display: block;
      border-radius: 6px;
      padding: 0.35rem 0.5rem;
      color: #475569;
      font-size: 0.78rem;
      line-height: 1.35;
      text-decoration: none;
      overflow-wrap: anywhere;
    }}

    .toc-list summary > a {{ flex: 1; }}
    .toc-list summary:hover, .toc-list a:hover, .toc-list a[aria-current="location"] {{
      background: #f0f9ff;
      color: #075985;
      text-decoration: none;
    }}

    .toc-level-2 > a, .toc-level-2 > details > summary > a {{
      color: #0f172a;
      font-weight: 700;
    }}

    .toc-level-3 > a, .toc-level-3 > details > summary > a {{
      font-weight: 600;
    }}

    .toc-level-4 > a {{
      color: #64748b;
    }}

    main {{
      min-width: 0;
      width: 100%;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 12px;
      padding: 2rem;
      box-shadow: 0 1px 2px rgba(0,0,0,0.05);
    }}

    @media (max-width: 900px) {{
      .docs-layout {{
        display: block;
        padding-bottom: 2.75rem;
      }}

      .docs-sidebar {{
        position: relative;
        top: auto;
        height: auto;
        max-height: min(420px, 65vh);
        margin-bottom: 0.75rem;
      }}

      .docs-back-to-top {{
        position: fixed;
        right: 0.75rem;
        bottom: 0.75rem;
        z-index: 1;
        margin: 0;
      }}
    }}

    @media (max-width: 640px) {{
      main {{
        padding: 1.25rem;
        border-radius: 10px;
      }}
      body {{
        padding: 0.5rem;
      }}
    }}

    /* Typography */
    h1, h2, h3, h4, h5, h6 {{
      margin-top: 1.5em;
      margin-bottom: 0.5em;
      font-weight: 600;
      line-height: 1.25;
      scroll-margin-top: 1rem;
    }}

    h1 {{
        font-size: 4.25em;
        border-bottom: 2px solid #e5e7eb;
        padding-bottom: 0.3em;
        margin-top: 0;
        color: #082f49;
    }}

    h2 {{
      font-size: 1.75em;
      border-bottom: 1px solid #e5e7eb;
      padding-bottom: 0.2em;
    }}
    h3 {{ font-size: 1.5em; }}
    h4 {{ font-size: 1.25em; }}
    h5 {{ font-size: 1.1em; }}
    h6 {{ font-size: 1em; color: #6b7280; }}

    p {{
      margin: 1em 0;
    }}

    /* Links */
    a {{
      color: #0b57d0;
      text-decoration: none;
      transition: color 0.2s ease;
    }}

    a:hover {{
      color: #0842a0;
      text-decoration: underline;
    }}

    /* Code */
    code {{
        font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.875em;
        background: #f1f5f9;
        padding: 0.2em 0.4em;
        border-radius: 0px;
        color: #075985;

    }}

    pre {{
        background: #0f172a;
        color: #dbe4ff;
        font-size: 16px;
        padding: 1rem;
        border-radius: 10px;
        overflow-x: auto;
        /* line-height: 1.45; */
        margin: 1.25em 0;
    }}

    pre code {{
      background: none;
      padding: 0;
      color: inherit;
      font-size: 0.85em;
    }}

    /* Blockquotes */
    blockquote {{
      margin: 1em 0;
      padding: 0.5em 1em;
      border-left: 4px solid #e5e7eb;
      background: #f9fafb;
      border-radius: 0 6px 6px 0;
      color: #4b5563;
    }}

    /* Lists */
    ul, ol {{
      margin: 1em 0;
      padding-left: 2em;
    }}

    li {{
      margin: 0.25em 0;
    }}

    li > ul, li > ol {{
      margin: 0.25em 0;
    }}

    /* Tables */
    table {{
      border-collapse: collapse;
      width: 100%;
      margin: 1.25em 0;
      overflow-x: auto;
      display: block;
    }}

    th, td {{
      border: 1px solid #e5e7eb;
      padding: 10px 12px;
      text-align: left;
    }}

    th {{
      background: #f9fafb;
      font-weight: 600;
    }}

    tr:nth-child(even) {{
      background: #fafbfc;
    }}

    /* Images */
    img {{
      max-width: 100%;
      height: auto;
      border-radius: 8px;
    }}

    /* Horizontal rule */
    hr {{
      border: none;
      border-top: 2px solid #e5e7eb;
      margin: 2em 0;
    }}

    /* Task lists */
    input[type="checkbox"] {{
      margin-right: 0.5em;
    }}

    @media print {{
      body {{ padding: 0; }}
      .docs-layout {{ display: block; max-width: none; }}
      .docs-sidebar {{ display: none; }}
      main {{ border: 0; box-shadow: none; }}
    }}
  </style>
</head>
<body>
  <div class="docs-layout">
    <aside class="docs-sidebar">
      <div class="docs-sidebar-header">
        <div class="docs-sidebar-title">KDB Documentation</div>
        <p class="docs-sidebar-subtitle">Contents</p>
        <span class="docs-version">Version {version}</span>
        <div class="docs-search" hidden>
          <label for="docs-search">Search contents</label>
          <input id="docs-search" type="search" placeholder="Search headings and content..." autocomplete="off" />
        </div>
      </div>
      <nav class="docs-toc" aria-label="Documentation table of contents">{}
        <p class="docs-search-empty" role="status" hidden>No matching sections.</p>
      </nav>
      <a class="docs-back-to-top" href="#">Back to top</a>
    </aside>
    <main>{}</main>
  </div>
  <script>{toc_script}</script>
</body>
</html>"##,
        toc, body
    );
    Ok(Html(page))
}

pub async fn meta_operations(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<Json<serde_json::Value>> {
    validate_access_key(&state, &headers)?;
    let gateway_path = format!("{}/gateway", state.base_path);
    let payload = format!(
        r#"{{
  "service":"kokoadb",
  "version":"{}",
  "endpoint":"{}",
  "operations":{{
    "create_db":{{"writes":true,"required":[],"optional":[],"description":"Create/initialize db. Missing db is only creatable via create_db, insert, or import_jsonl."}},
    "db_exists":{{"writes":false,"required":[],"optional":[],"description":"Check whether db exists (remote-aware in s3 mode: local or remote)"}},
    "list_commands":{{"writes":false,"required":[],"optional":[],"description":"List all supported gateway operations as plain command names"}},
    "list_dbs":{{"writes":false,"required":[],"optional":[],"description":"List currently loaded/open dbs in this instance, including location flags (on_local,on_s3) and local file size (bytes) when present"}},
    "list_all_dbs":{{"writes":false,"required":[],"optional":[],"description":"List all known dbs. local mode: filesystem scan; s3 mode: union of loaded, local files, and remote manifests. Includes location flags (on_local,on_s3) and loaded flag"}},
    "system_get_storage_info":{{"writes":false,"required":[],"optional":[],"description":"Report instance storage mode, local data directory and total file size, and configured S3 location, topology, and replication settings"}},
    "system_get_inventory":{{"writes":false,"required":[],"optional":["limit","offset"],"description":"List DB inventory from the always-on internal system catalog"}},
    "system_refresh_inventory":{{"writes":true,"required":[],"optional":[],"description":"Reinspect discoverable local/S3 DBs, update the internal system catalog inventory, and remove unavailable database rows"}},
    "purge_system_db":{{"writes":true,"required":[],"optional":[],"description":"Delete the local __kdb_system.db catalog and immediately rebuild it from currently discoverable databases"}},
    "system_get_db_status":{{"writes":false,"required":["db"],"optional":[],"description":"Return live status for one DB and its system-catalog row"}},
    "system_snapshot_db_stats":{{"writes":true,"required":[],"optional":["db"],"description":"Persist stats snapshots for active DBs, or one DB when db is provided"}},
    "system_query_db_stats":{{"writes":false,"required":[],"optional":["db","start","end","limit","offset"],"description":"Query historical DB stats snapshots from the internal system catalog"}},
    "system_list_db_events":{{"writes":false,"required":[],"optional":["db","limit","offset"],"description":"List DB lifecycle/error events from the internal system catalog"}},
    "get_system_stats":{{"writes":false,"required":[],"optional":[],"description":"Instance-local uptime, request counters, rolling windows, process memory, active DBs, write queue usage, and memory_breakdown diagnostics"}},
    "system_memory":{{"writes":false,"required":[],"optional":[],"description":"Process memory and write queue usage, including system_stats and memory_breakdown for SQLite, cached/pending payload estimates, outstanding writes, and S3 buffers"}},
    "cleanup_temp_artifacts":{{"writes":true,"required":[],"optional":["older_than_secs(default=600)"],"description":"Delete stale temp files (`._tmp_*`,`_tmp_*`) under data dir"}},
    "insert":{{"writes":true,"required":["namespace","data(object|array<object>)"],"optional":["_user_id","metadata(hidden document metadata)","ttl_seconds","expiry_behavior(archive|delete)","lifecycle(single insert only)","allow_system_timestamps","unique_fields(composite)","on_conflict(skip|error)","commit","dry_run"],"description":"Insert one or many documents. A singular insert may atomically schedule named lifecycle transitions. _user_id can be supplied in payload or per data object and is stored as a document column. metadata is stored separately in _metadata and is hidden from normal reads. commit=false returns prepared pending items with generated ids/timestamps before the queued write commits"}},
    "schedule_transition":{{"writes":true,"required":["document_id|id","name","at|after_seconds","when","update"],"optional":["namespace","ttl_seconds","expiry_behavior"],"description":"Create or replace one named pending lifecycle transition for an existing document"}},
    "cancel_transition":{{"writes":true,"required":["transition_id|document_id+name"],"optional":[],"description":"Cancel a pending lifecycle transition while preserving its history row"}},
    "get_transition":{{"writes":false,"required":["transition_id|document_id+name"],"optional":[],"description":"Fetch one document lifecycle transition"}},
    "list_transitions":{{"writes":false,"required":[],"optional":["document_id","namespace","name","status","execute_at_from","execute_at_to","limit","offset","page","per_page"],"description":"List and paginate document lifecycle transitions"}},
    "retry_transition":{{"writes":true,"required":["transition_id|document_id+name"],"optional":["at|after_seconds"],"description":"Return a failed lifecycle transition to pending; failures never retry automatically"}},
    "update":{{"writes":true,"required":["data(object with _id)|filter+data(object)|data(array<object with _id>)"],"optional":["namespace|scope=all","user_id(explicit single id only)","metadata(explicit single id only)","allow_system_timestamps","replace(single only)","lifecycle(explicit single id only)","max_docs","commit","dry_run"],"description":"Update one or many documents. A singular explicit-id update may reassign its _user_id through payload.user_id, replace its separate _metadata object, and atomically add or replace named lifecycle transitions. data._user_id and data._metadata are rejected; data._namespace is discarded. _created_at/_modified_at require allow_system_timestamps=true. replace=true is only allowed for single-document update by _id. commit=false explicit-id updates return prepared pending items; filter updates return queued acknowledgement"}},
    "upsert":{{"writes":true,"required":["namespace","filter","insert_data"],"optional":["_user_id","update_data","expiry_behavior(archive|delete)","lifecycle(max_docs=1 only)","max_docs","dry_run"],"description":"Update matches or insert on miss. Singular upserts may atomically schedule named lifecycle transitions. An exact _id or _id.$eq filter becomes the inserted _id; _id remains prohibited in insert_data/update_data"}},
    "get_namespace_stats":{{"writes":false,"required":["namespace"],"optional":[],"description":"Exact live/archive counts and bytes for one namespace"}},
    "get_data_count":{{"writes":false,"required":[],"optional":[],"description":"Return exact current counts for documents with namespace breakdowns, identity statuses, non-deleted files, metric events, and all user-created SQL tables"}},
    "get_db_stats":{{"writes":false,"required":[],"optional":[],"description":"Return current in-memory request counters for the current db"}},
    "snapshot_db_stats":{{"writes":true,"required":[],"optional":[],"description":"Persist one current-db stats snapshot into __kdb_db_stats_rollups"}},
    "query_db_stats":{{"writes":false,"required":[],"optional":["start","end","limit(default=100,max=1000)"],"description":"Query persisted db stats snapshots from __kdb_db_stats_rollups"}},
    "get_system_config":{{"writes":false,"required":[],"optional":[],"description":"List key/value rows from the internal system config table for current db"}},
    "recompute_stats":{{"writes":true,"required":[],"optional":[],"description":"Enqueue admin job to recompute __kdb_system_stats globally"}},
    "list_namespaces":{{"writes":false,"required":[],"optional":[],"description":"List namespaces with live/archive stats"}},
    "sql_list_tables":{{"writes":false,"required":[],"optional":[],"description":"List user-created tables for the current db (excludes __kdb_* and sqlite_* tables)"}},
    "sql_get_table_schema":{{"writes":false,"required":["table"],"optional":[],"description":"Return schema columns for one user-created SQL table. Safely wraps PRAGMA table_info without exposing PRAGMA through sql_execute"}},
    "change_namespace":{{"writes":true,"required":["from_namespace","to_namespace"],"optional":["ids|filter|max_docs|dry_run"],"description":"Move documents from one namespace to another by updating namespace and stats"}},
    "rename_namespace":{{"writes":true,"required":["from_namespace","to_namespace"],"optional":[],"description":"Rename a namespace across live+__kdb_archive tables and refresh stats"}},
    "vacuum_db":{{"writes":true,"required":[],"optional":[],"description":"Enqueue admin job to run SQLite VACUUM (rebuild/compact database file)"}},
    "reap_db":{{"writes":true,"required":[],"optional":[],"description":"Run TTL/archive cleanup and due document lifecycle transitions now for current db"}},
    "load_db":{{"writes":true,"required":[],"optional":[],"description":"s3 only: load and warm db into memory/cache without querying. Returns loaded=true if newly loaded, false if already loaded"}},
    "sync_db":{{"writes":true,"required":[],"optional":[],"description":"s3 only: force snapshot+manifest sync for current db"}},
    "create_snapshot":{{"writes":true,"required":[],"optional":[],"description":"Alias of sync_db"}},
    "list_snapshots":{{"writes":false,"required":[],"optional":[],"description":"s3 only: list available versioned snapshots for current db"}},
    "compact_wal":{{"writes":true,"required":[],"optional":["retain_segments"],"description":"s3 only: compact manifest segment list and retain latest N segments (default 1000)"}},
    "get_sync_status":{{"writes":false,"required":[],"optional":[],"description":"s3 only: inspect local/remote manifest+snapshot status for current db"}},
    "verify_db":{{"writes":false,"required":[],"optional":[],"description":"s3 only: verify manifest/snapshot/segment object presence for current db"}},
    "restore_snapshot":{{"writes":true,"required":[],"optional":["snapshot_id"],"description":"s3 only: drop local copy and restore current db from snapshot. snapshot_id omitted => latest"}},
    "restore_backup":{{"writes":true,"required":["backup_db_path|backup_id|backup_tag|backup_at|latest=true"],"optional":[],"description":"Restore db from catalog selector or explicit backup path (local path or s3:// in s3 mode). Supports .zst backups"}},
    "create_index":{{"writes":true,"required":["index_path"],"optional":["index_name"],"description":"Create a manual expression index on documents JSON path"}},
    "drop_index":{{"writes":true,"required":["index_name|index_path"],"optional":[],"description":"Drop index by explicit index_name, or by index_path (manual+auto derived names)"}},
    "list_indexes":{{"writes":false,"required":[],"optional":[],"description":"List indexes currently defined for the internal documents table"}},
    "reindex_fts":{{"writes":true,"required":[],"optional":[],"description":"Enqueue async FTS rebuild job for current db (create/rebuild + backfill)"}},
    "drop_fts_index":{{"writes":true,"required":[],"optional":[],"description":"Enqueue async FTS drop job for current db (drop FTS table/triggers)"}},
    "enable_fts_index":{{"writes":true,"required":[],"optional":["enable(default=true)"],"description":"Set db-level FTS access flag only; indexing lifecycle is controlled by reindex_fts/drop_fts_index"}},
    "clone_db":{{"writes":true,"required":["to_db_path"],"optional":[],"description":"Clone current db into to_db_path using snapshot copy"}},
    "create_backup":{{"writes":true,"required":[],"optional":["backup_db_path","backup_tag"],"description":"Enqueue async backup job for current db. backup_db_path can be local path or s3://bucket/object-path. Directory/prefix targets generate compressed .db.zst backups"}},
    "delete_db":{{"writes":true,"required":[],"optional":[],"description":"Synchronously snapshot and archive-backup the current database, then permanently remove its local and live S3 artifacts"}},
    "list_backups":{{"writes":false,"required":[],"optional":["backup_tag","limit","offset"],"description":"List backup catalog entries for current db"}},
    "tag_backup":{{"writes":true,"required":["backup_id|backup_db_path"],"optional":["backup_tag"],"description":"Set or clear backup tag for a catalog entry"}},
    "offload_db":{{"writes":true,"required":[],"optional":[],"description":"s3 only: flush/sync, close connection, remove local db files"}},
    "delete":{{"writes":true,"required":["id|ids|filter"],"optional":["namespace|scope=all","ttl_seconds","purge","max_docs","dry_run"],"description":"Soft delete by default: move matched documents to __kdb_archive and remove from live data. purge=true hard-deletes instead"}},
    "drop_namespace":{{"writes":true,"required":["namespace"],"optional":["ttl_seconds","max_docs","purge","dry_run"],"description":"Archive+delete namespace or hard delete when purge=true"}},
    "set_ttl":{{"writes":true,"required":["ids|filter","ttl_seconds"],"optional":["namespace|scope=all","expiry_behavior(archive|delete)","max_docs","dry_run"],"description":"Set/reset document TTL and optional expiry behavior. ids mode allows optional namespace; filter mode requires namespace unless scope=all"}},
    "purge_archive":{{"writes":true,"required":["txn_id|ids|namespace/filter"],"optional":["dry_run"],"description":"Hard delete documents from archive only (txn_id maps to archive _txn_id)"}},
    "restore_archive":{{"writes":true,"required":["txn_id|ids|namespace/filter"],"optional":["on_conflict(skip|replace|patch)","dry_run"],"description":"Restore documents from archive. on_conflict controls skip/replace/patch; txn_id maps to archive _txn_id"}},
    "count":{{"writes":false,"required":[],"optional":["namespace|scope=all","user_id(string|string[]|$eq|$ne|$in|$nin|$exists)","filter","include_archive","archive_only","cache"],"description":"Count matching documents"}},
    "aggregate":{{"writes":false,"required":["compute"],"optional":["namespace|scope=all","user_id(string|string[]|$eq|$ne|$in|$nin|$exists)","filter","include_archive","archive_only","cache"],"description":"Set-level compute metrics over matched documents"}},
    "query":{{"writes":false,"required":["namespace(string|string[], '*' allowed)"],"optional":["search","user_id(string|string[]|$eq|$ne|$in|$nin|$exists)","attach_users","attach_user_fields(default=id,first_name,last_name,profile_photo)","filter","sort(object|string)","limit","offset","page","per_page","compute","lookups(map)","lookup_depth_override","fields","exclude_fields","include_namespace(include_name)","include_metadata","include_archive","archive_only","explain","cache","force_db"],"description":"Query documents, or run live-document FTS when payload.search is present. Exact _id/_id.$in filters see pending accepted writes unless force_db=true. FTS defaults to _search_score ASC, _created_at DESC. _metadata is omitted unless include_metadata=true"}},
    "multi_query":{{"writes":false,"required":["operations(array with alias+namespace(string|string[])+payload)"],"optional":["on_error(fail|continue, default=fail)"],"description":"Execute multiple independent document queries sequentially on one database and one connection. Each child uses the normal query engine, cache, projection, lookup, FTS, attachments, and pagination behavior"}},
    "stream_append":{{"writes":true,"required":["stream","items(nonempty array of objects)"],"optional":["type(required on first append)","tenant_id(on first append)","user_id(on first append)","metadata(on first append)","commit(true only)"],"description":"Atomically append messages to a named stream and assign permanent sequence numbers. The database must already exist."}},
    "stream_read":{{"writes":false,"required":["stream"],"optional":["before(exclusive)","after(exclusive)","limit"],"description":"Read recent and compacted messages in one timeline, with stream-wide counters."}},
    "stream_delete":{{"writes":true,"required":["stream","seq"],"optional":["commit(true only)"],"description":"Delete one message from either recent rows or a compacted chunk."}},
    "stream_drop":{{"writes":true,"required":["stream"],"optional":["commit(true only)"],"description":"Delete a stream and all its messages."}},
    "stream_update_metadata":{{"writes":true,"required":["stream","metadata(object)"],"optional":["commit(true only)"],"description":"Replace the stream metadata without changing its type or messages."}},
    "stream_list":{{"writes":false,"required":[],"optional":["prefix","type","filter","limit","offset"],"description":"List stream metadata and maintained message counters without reading message bodies."}},
    "stream_aggregate":{{"writes":false,"required":[],"optional":["prefix","type","filter","compute","group_by(type)","limit(with group_by)","offset(with group_by)"],"description":"Count streams and sum maintained counters, optionally grouped by type."}},
    "metrics_ingest":{{"writes":true,"required":["events(array<object>)"],"optional":["commit(default=false)"],"description":"Append metric events. events[] requires event; ts defaults to server UTC now; value defaults to 1; dimensions/metadata must be objects when provided"}},
    "metrics_query":{{"writes":false,"required":["event|events","range|start+end","metrics"],"optional":["alias","label","interval","bucket_label","filter","group_by","sort","limit","offset","batch"],"description":"Aggregate metric events into named result sets with groups and metrics labels"}},
    "metrics_catalog":{{"writes":false,"required":[],"optional":["type(event|dimension)","name","value","limit","offset"],"description":"List discovered metrics catalog entries. Ingest registers event names and dimension paths as type/name/value rows"}},
    "user_create":{{"writes":true,"required":[],"optional":["users(array of user_create objects; exclusive with single-user fields; max=KOKOADB_IDENTITY_CREATE_MAX_BATCH, default 500)","on_error(fail|continue, default=fail)","commit","user_id(non-empty string; generated as dashless uuid4 when omitted)","email","username","phone","first_name","last_name","profile_photo","status(default=active)","status_reason","password_hash","password_algo","requires_password_change(default=false)","provider","provider_user_id","data"],"description":"Create one or many identity users with atomic user/provider/event writes. Batch fail rolls back all; continue returns per-user results. Does not authenticate; password hashes are app-provided"}},
    "user_get":{{"writes":false,"required":["user_id|id|email|username|provider+provider_user_id"],"optional":["include_credentials(default=false)"],"description":"Fetch one identity user by local id, email, username, or provider mapping. include_credentials=true adds password_hash and password_algo to the returned item"}},
    "user_query":{{"writes":false,"required":[],"optional":["search|q","status","email","username","filter(Filter Operators on data.*)","sort","limit","offset","page","per_page"],"description":"List/query identity users with pagination, sorting, and application-data filtering"}},
    "user_get_details":{{"writes":false,"required":["user_id|id|email|username"],"optional":[],"description":"Fetch one identity user with login methods, providers, and recent identity events"}},
    "user_update":{{"writes":true,"required":["user_id|id"],"optional":["email","username","phone","first_name","last_name","profile_photo","requires_password_change","email_verified_at","phone_verified_at","data"],"description":"Update identity user profile metadata and app data; does not authenticate"}},
    "user_update_password":{{"writes":true,"required":["user_id|id","password_hash","password_algo"],"optional":["requires_password_change"],"description":"Replace an existing user's application-generated password hash and algorithm atomically; never returns the hash"}},
    "user_update_status":{{"writes":true,"required":["user_id|id","status"],"optional":["status_reason","status_expires_at|status_expires_in","status_next","status_next_reason","changed_by"],"description":"Update app-defined user status and optionally schedule a future transition; logs an identity event"}},
    "user_delete":{{"writes":true,"required":["user_id|id"],"optional":["purge","status_reason"],"description":"Soft delete user by default and revoke active tokens. purge=true hard-deletes user, providers, tokens, and events"}},
    "user_create_token":{{"writes":true,"required":["user_id|id","kind","token_hash"],"optional":["expires_at|expires_in","allow_multi(default=false)","data"],"description":"Store an app-generated token hash. allow_multi=false revokes active tokens for the same user+kind before insert"}},
    "user_get_token":{{"writes":false,"required":["token_id|id OR token_hash+kind"],"optional":[],"description":"Read token metadata and derived active/used/revoked/expired status without exposing token_hash"}},
    "user_consume_token":{{"writes":true,"required":["token_hash","kind"],"optional":[],"description":"Atomically mark one active, unexpired token as used. Replays and unavailable tokens return consumed=false without revealing why"}},
    "user_revoke_token":{{"writes":true,"required":["token_id|id OR token_hash+kind OR user_id"],"optional":["kind(with user_id)"],"description":"Atomically revoke active token hashes selected by token id, token hash+kind, or user id with an optional kind"}},
    "user_link_provider":{{"writes":true,"required":["user_id|id","provider","provider_user_id"],"optional":["email","data"],"description":"Link an OAuth/custom provider identity to a local user"}},
    "user_unlink_provider":{{"writes":true,"required":["provider","provider_user_id"],"optional":["user_id|id"],"description":"Unlink one provider identity; user_id makes the unlink strict when provided"}},
    "file_create":{{"writes":true,"required":["storage_backend","storage_path"],"optional":["id(non-empty string; generated as dashless uuid4 when omitted)","bucket(default=default)","filename","content_type","size_bytes","sha256","status(default=active)","owner_type","owner_id","metadata","uploaded_at(default=now)","expires_at"],"description":"Create file/object metadata only. Kokoadb does not upload, download, or delete file bytes"}},
    "file_get":{{"writes":false,"required":["id"],"optional":[],"description":"Fetch one file metadata row by id"}},
    "file_query":{{"writes":false,"required":[],"optional":["bucket","status","owner_type","owner_id","storage_backend","content_type","search|q","filter(Filter Operators on metadata.*)","sort","limit","offset","page","per_page"],"description":"List/query visible non-deleted file metadata rows with pagination, sorting, and JSON metadata filtering"}},
    "file_update":{{"writes":true,"required":["id"],"optional":["bucket","storage_backend","storage_path","filename","content_type","size_bytes","sha256","status","owner_type","owner_id","metadata","uploaded_at","expires_at"],"description":"Update mutable file metadata only; does not move object bytes"}},
    "file_delete":{{"writes":true,"required":["id"],"optional":["purge"],"description":"Soft delete file metadata by default (status=deleted). purge=true hard-deletes metadata row only"}},
    "sql_execute":{{"writes":true,"required":["sql"],"optional":["params","commit"],"description":"Config-gated direct SQL execution. Supports a single SELECT/WITH/EXPLAIN/INSERT/UPDATE/DELETE/REPLACE statement, plus CREATE TABLE, CREATE INDEX, DROP INDEX, and ALTER TABLE ... ADD COLUMN for non-__kdb_* objects; write statements follow normal commit=false accepted-ack queue behavior"}},
    "export_jsonl":{{"writes":true,"required":[],"optional":["target_path","compress(default=true)","include_system_timestamps(default=true)","namespace|scope=all","filter","sort(object|string)","limit","offset","page","per_page","fields","exclude_fields","include_archive","archive_only"],"description":"Create async JSONL export job and return job_id + resolved target_path"}},
    "create_import_upload_url":{{"writes":false,"required":["filename(.jsonl|.jsonl.zst)"],"optional":["content_type(default=application/x-ndjson)","source_hash","expires_in(60..3600, default=900)"],"description":"Create a short-lived presigned S3 PUT URL for a JSONL import source. Upload directly, then pass the returned source_path to import_jsonl"}},
    "create_download_url":{{"writes":false,"required":["type(export|backup|snapshot)","job_id(export)|backup_id(backup)|snapshot_id|latest(snapshot)"],"optional":["expires_in(60..3600, default=300)"],"description":"Resolve a completed cataloged S3 artifact, verify it exists, and return a short-lived presigned GET URL. Arbitrary object paths are not accepted"}},
    "import_jsonl":{{"writes":true,"required":["namespace","source_path"],"optional":["source_hash","drop_keys","on_conflict(error|skip|replace|merge)","ignore_input_id","allow_system_timestamps","batch_size","resumable"],"description":"Create async JSONL import job and return job_id. Background worker streams batches into namespace"}},
    "get_job":{{"writes":false,"required":["job_id"],"optional":["job_type(import_jsonl|export_jsonl|create_backup|reindex_fts|drop_fts_index|vacuum_db|recompute_stats|replication)"],"description":"Get one async job by id"}},
    "list_jobs":{{"writes":false,"required":[],"optional":["job_type(import_jsonl|export_jsonl|create_backup|reindex_fts|drop_fts_index|vacuum_db|recompute_stats|replication)","status","limit","offset"],"description":"List async jobs across supported job types"}},
    "continue_job":{{"writes":true,"required":["job_id"],"optional":["job_type(import_jsonl|export_jsonl|create_backup|reindex_fts|drop_fts_index|vacuum_db|recompute_stats|replication)"],"description":"Resume/retry a job when supported by its job type"}},
    "abort_job":{{"writes":true,"required":["job_id"],"optional":["job_type(import_jsonl|export_jsonl|create_backup|reindex_fts|drop_fts_index|vacuum_db|recompute_stats|replication)"],"description":"Abort/cancel a job when supported by its job type"}},
    "transaction":{{"writes":true,"required":["payload.operations(array<operation>)"],"optional":["payload.on_error(fail|continue, default=fail)","payload.operations[].payload.unique_fields","payload.operations[].payload.on_conflict(skip|error, default=error)"],"description":"Apply insert/update/upsert/delete operations in one SQL transaction. fail rolls back everything; continue uses per-operation savepoints and commits successful children. Nested inserts support namespace-scoped composite unique_fields checks; nested upserts return inserted/updated/no_change action data"}}
  }}
}}"#,
        env!("CARGO_PKG_VERSION"),
        gateway_path
    );
    let value = serde_json::from_str(&payload).unwrap_or_else(
        |_| json!({"status":"error","error":"meta/operations payload build failed"}),
    );
    Ok(Json(value))
}

#[cfg(test)]
mod docs_tests {
    use super::render_docs_markdown;

    #[test]
    fn docs_renderer_builds_toc_and_heading_anchors() {
        let (body, toc) = render_docs_markdown(
            "# KDB\n\n## API Surface\n\n### `query` operation\n\n## API Surface\n",
        );

        assert!(body.contains("<h2 id=\"api-surface\">API Surface</h2>"));
        assert!(body.contains("<h3 id=\"query-operation\"><code>query</code> operation</h3>"));
        assert!(body.contains("<h2 id=\"api-surface-2\">API Surface</h2>"));
        assert!(toc.contains("href=\"#api-surface\""));
        assert!(toc.contains("href=\"#query-operation\""));
        assert!(toc.contains("href=\"#api-surface-2\""));
    }

    #[test]
    fn docs_renderer_ignores_heading_text_inside_code_blocks() {
        let (_, toc) = render_docs_markdown("## Real section\n\n```md\n## Not a section\n```\n");

        assert!(toc.contains("Real section"));
        assert!(!toc.contains("Not a section"));
    }

    #[test]
    fn docs_toc_nests_sections_and_starts_with_closed_branches() {
        let (_, toc) = render_docs_markdown(
            "## Documents\n\n### Query language\n\n#### Projection\n\n##### Fields\n\n### Lookup operators\n\n## Identity store\n",
        );
        assert_eq!(
            toc,
            concat!(
                "<ul class=\"toc-list\"><li class=\"toc-level-2\"><details>",
                "<summary><a href=\"#documents\">Documents</a></summary><ul class=\"toc-list\">",
                "<li class=\"toc-level-3\"><details><summary><a href=\"#query-language\">Query language</a></summary>",
                "<ul class=\"toc-list\"><li class=\"toc-level-4\"><details>",
                "<summary><a href=\"#projection\">Projection</a></summary>",
                "<ul class=\"toc-list\"><li class=\"toc-level-5\"><a href=\"#fields\">Fields</a></li></ul></details></li>",
                "</ul></details></li>",
                "<li class=\"toc-level-3\"><a href=\"#lookup-operators\">Lookup operators</a></li></ul></details></li>",
                "<li class=\"toc-level-2\"><a href=\"#identity-store\">Identity store</a></li></ul>"
            ),
        );
    }
}
