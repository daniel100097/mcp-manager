use std::collections::HashSet;

use app::actions::tool_executions::reject_external_schema_refs;
use app::models::{generate_exposed_name, normalize_allowed_host, normalize_server_slug, url_matches_allowed_hosts};
use app::services::ssrf::{public_https_base_url, validate_outbound_url};
use app::services::upstream_mcp::strip_url_query_params;
use serde_json::json;
use url::Url;

#[test]
fn ssrf_blocks_ip_literals_and_private_ranges() {
    let blocked = [
        "http://mcp.example.com/mcp",
        "https://user:pass@mcp.example.com/mcp",
        "https://127.0.0.1/mcp",
        "https://10.0.0.5/mcp",
        "https://172.16.0.1/mcp",
        "https://192.168.1.10/mcp",
        "https://100.64.0.1/mcp",
        "https://169.254.169.254/latest/meta-data/",
        "https://0.0.0.0/mcp",
        "https://[::1]/mcp",
        "https://[::ffff:10.0.0.5]/mcp",
        "https://[::ffff:169.254.169.254]/mcp",
        "https://[64:ff9b::10.0.0.1]/mcp",
        "https://[2002:0a00:0001::1]/mcp",
        "https://[2002:0808:0808::1]/mcp",
        "https://[fec0::1]/mcp",
        "https://[::ffff:0:10.0.0.1]/mcp",
        "https://[fe80::1]/mcp",
        "https://[fc00::1]/mcp",
        "https://localhost/mcp",
        "https://sub.localhost/mcp",
        "https://metadata.google.internal/computeMetadata/v1/",
    ];

    for url in blocked {
        assert!(
            validate_outbound_url(url, false).is_err(),
            "expected SSRF block for {url}"
        );
    }

    assert!(validate_outbound_url("https://mcp.example.com/mcp", false).is_ok());

    // Private mode allows local/private dev endpoints but still blocks link-local / cloud metadata.
    assert!(validate_outbound_url("http://127.0.0.1:8080/mcp", true).is_ok());
    assert!(validate_outbound_url("https://169.254.169.254/latest/meta-data/", true).is_err());
    assert!(validate_outbound_url("https://metadata.google.internal/", true).is_err());
}

#[test]
fn query_param_secrets_are_stripped_from_error_messages() {
    let raw = "error sending request for url (https://upstream.example.com/mcp?api_key=super-secret-123) and fallback http://other.test?k=abc: connection refused";
    let sanitized = strip_url_query_params(raw);
    assert!(!sanitized.contains("super-secret-123"));
    assert!(!sanitized.contains("k=abc"));
    assert!(sanitized.contains("https://upstream.example.com/mcp?<redacted>"));
    assert!(sanitized.contains("http://other.test?<redacted>"));
}

#[test]
fn transport_error_classification_handles_rmcp_auth_required_and_ignores_port_8401() {
    let auth_err =
        app::services::upstream_mcp::classify_transport_error("Auth required: Bearer realm=\"mcp\"".to_owned(), &[]);
    assert!(auth_err.is_auth_required());

    let port_err =
        app::services::upstream_mcp::classify_transport_error("tcp connect error to host:8401".to_owned(), &[]);
    assert!(!port_err.is_auth_required());
}

#[test]
fn external_schema_refs_are_rejected() {
    let safe = json!({
        "type": "object",
        "$defs": { "id": { "type": "string" } },
        "properties": { "issue": { "$ref": "#/$defs/id" } }
    });
    assert!(reject_external_schema_refs(&safe).is_ok());

    let remote = json!({
        "type": "object",
        "properties": { "a": { "$ref": "https://evil.example.com/schema.json" } }
    });
    assert!(reject_external_schema_refs(&remote).is_err());

    let file_ref = json!({
        "type": "object",
        "properties": { "a": { "$ref": "file:///etc/passwd" } }
    });
    assert!(reject_external_schema_refs(&file_ref).is_err());
}

#[test]
fn allowed_host_matching_is_strict_and_https_only() {
    assert_eq!(
        normalize_allowed_host("Tickets.Example.COM").unwrap(),
        "tickets.example.com"
    );
    assert_eq!(
        normalize_allowed_host("api.example.com:443").unwrap(),
        "api.example.com"
    );
    assert_eq!(
        normalize_allowed_host("api.example.com:8443").unwrap(),
        "api.example.com:8443"
    );
    assert!(normalize_allowed_host("*.example.com").is_err());
    assert!(normalize_allowed_host("https://example.com").is_err());
    assert!(normalize_allowed_host("10.0.0.1").is_err());

    let allow = vec!["tickets.example.com".to_owned(), "api.example.com:8443".to_owned()];
    assert!(url_matches_allowed_hosts(
        &Url::parse("https://tickets.example.com/api/issues").unwrap(),
        &allow
    ));
    assert!(!url_matches_allowed_hosts(
        &Url::parse("http://tickets.example.com/api/issues").unwrap(),
        &allow
    ));
    assert!(!url_matches_allowed_hosts(
        &Url::parse("https://tickets.example.com:8443/api").unwrap(),
        &allow
    ));
    assert!(url_matches_allowed_hosts(
        &Url::parse("https://api.example.com:8443/v1").unwrap(),
        &allow
    ));
}

#[test]
fn server_slugs_and_exposed_tool_names_follow_invariants() {
    assert_eq!(normalize_server_slug("YouTrack Cloud").unwrap(), "youtrack_cloud");
    assert!(normalize_server_slug("custom").is_err());
    assert!(normalize_server_slug("mcp-manager").is_err());
    assert!(normalize_server_slug("123server").is_err());
    assert!(normalize_server_slug("a_very_long_server_slug_exceeding_24_chars").is_err());

    let mut used = HashSet::new();
    let short = generate_exposed_name("yt", "get-issue", &used);
    assert_eq!(short, "yt__get_issue");
    used.insert(short.clone());

    // Collision with an existing exposed name falls back to deterministic hash suffix.
    let collided = generate_exposed_name("yt", "get.issue", &used);
    assert_ne!(collided, short);
    assert!(collided.len() <= 40);

    let long = generate_exposed_name(
        "youtrack",
        "search_all_project_issues_with_custom_fields_and_attachments",
        &used,
    );
    assert!(long.len() <= 40);
    assert!(
        long.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    );
}

#[test]
fn public_https_base_url_rejects_local_urls() {
    assert!(public_https_base_url("http://localhost:8000").is_none());
    assert!(public_https_base_url("https://127.0.0.1:8443").is_none());
    assert_eq!(
        public_https_base_url("https://mcp.example.com/").as_deref(),
        Some("https://mcp.example.com")
    );
}
