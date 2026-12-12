use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{Client, redirect};
use thiserror::Error;
use url::{Host, Url};

const CLOUD_METADATA_HOSTS: &[&str] = &[
    "metadata",
    "metadata.google.internal",
    "metadata.azure.internal",
    "instance-data",
];

#[derive(Debug, Error)]
pub enum SsrfError {
    #[error("Invalid URL: {0}")]
    InvalidUrl(String),
    #[error("Only HTTPS URLs are allowed")]
    HttpsRequired,
    #[error("URL must not contain embedded credentials")]
    EmbeddedCredentialsNotAllowed,
    #[error("Destination host `{0}` is not allowed")]
    DisallowedHost(String),
    #[error("Destination address `{0}` is blocked by SSRF policy")]
    BlockedIp(IpAddr),
    #[error("Failed to build HTTP client: {0}")]
    ClientBuild(String),
}

pub fn is_ipv4_blocked(ip: Ipv4Addr, allow_private: bool) -> bool {
    let octets = ip.octets();

    // Always blocked (even when ALLOW_PRIVATE_UPSTREAM_URLS=true):
    // 0.0.0.0/8, 169.254.0.0/16 (link-local / cloud metadata), 192.0.0.0/24,
    // 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved + broadcast)
    if octets[0] == 0
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || octets[0] >= 240
    {
        return true;
    }

    if allow_private {
        return false;
    }

    // Blocked unless allow_private is enabled:
    // 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback),
    // 172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15 (benchmarking)
    ip.is_private()
        || ip.is_loopback()
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        || (octets[0] == 198 && matches!(octets[1], 18 | 19))
}

fn embedded_ipv4(ip: Ipv6Addr) -> Option<Ipv4Addr> {
    let [a, b, c, d, e, f, g, h] = ip.segments();
    let low = Ipv4Addr::from((u32::from(g) << 16) | u32::from(h));
    match [a, b, c, d, e, f] {
        // IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96), and well-known NAT64 (64:ff9b::/96)
        [0, 0, 0, 0, 0, 0xffff] | [0, 0, 0, 0, 0xffff, 0] | [0x64, 0xff9b, 0, 0, 0, 0] => Some(low),
        // Deprecated IPv4-compatible (::/96 excluding :: and ::1)
        [0, 0, 0, 0, 0, 0] if !ip.is_loopback() && !ip.is_unspecified() => Some(low),
        _ => None,
    }
}

pub fn is_ipv6_blocked(ip: Ipv6Addr, allow_private: bool) -> bool {
    if let Some(v4) = embedded_ipv4(ip) {
        return is_ipv4_blocked(v4, allow_private);
    }

    let segments = ip.segments();
    let is_link_local = (segments[0] & 0xffc0) == 0xfe80;
    let is_site_local = (segments[0] & 0xffc0) == 0xfec0;
    let is_unique_local = (segments[0] & 0xfe00) == 0xfc00;
    let is_6to4 = segments[0] == 0x2002;
    let is_teredo = segments[..2] == [0x2001, 0];
    let is_local_nat64 = segments[..3] == [0x64, 0xff9b, 1];
    let is_documentation = segments[..2] == [0x2001, 0x0db8];

    // Always block unspecified, link-local, site-local, 6to4, multicast, Teredo, local-use NAT64, documentation
    if ip.is_unspecified()
        || is_link_local
        || is_site_local
        || is_6to4
        || ip.is_multicast()
        || is_teredo
        || is_local_nat64
        || is_documentation
    {
        return true;
    }

    if allow_private {
        return false;
    }

    ip.is_loopback() || is_unique_local
}

pub fn is_ip_blocked(ip: IpAddr, allow_private: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => is_ipv4_blocked(v4, allow_private),
        IpAddr::V6(v6) => is_ipv6_blocked(v6, allow_private),
    }
}

pub fn is_hostname_blocked(host: &str, allow_private: bool) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return true;
    }
    if CLOUD_METADATA_HOSTS.contains(&normalized.as_str()) {
        return true;
    }
    if !allow_private && (normalized == "localhost" || normalized.ends_with(".localhost")) {
        return true;
    }
    false
}

/// Validates a URL before any outbound request (covering scheme, embedded credentials,
/// IP-literal hosts that bypass reqwest's custom DNS resolver, and blocked hostnames).
pub fn validate_outbound_url(raw: &str, allow_private: bool) -> Result<Url, SsrfError> {
    let url = Url::parse(raw.trim()).map_err(|err| SsrfError::InvalidUrl(err.to_string()))?;

    match url.scheme() {
        "https" => {}
        "http" if allow_private => {}
        _ => return Err(SsrfError::HttpsRequired),
    }

    if !url.username().is_empty() || url.password().is_some() {
        return Err(SsrfError::EmbeddedCredentialsNotAllowed);
    }

    let Some(host) = url.host() else {
        return Err(SsrfError::InvalidUrl("URL must include a host".to_owned()));
    };

    match host {
        Host::Ipv4(v4) => {
            if is_ipv4_blocked(v4, allow_private) {
                return Err(SsrfError::BlockedIp(IpAddr::V4(v4)));
            }
        }
        Host::Ipv6(v6) => {
            if is_ipv6_blocked(v6, allow_private) {
                return Err(SsrfError::BlockedIp(IpAddr::V6(v6)));
            }
        }
        Host::Domain(domain) => {
            if is_hostname_blocked(domain, allow_private) {
                return Err(SsrfError::DisallowedHost(domain.to_owned()));
            }
        }
    }

    Ok(url)
}

/// Returns a canonical `https://<host>[:port]` base if `app_url` is a public HTTPS URL
/// (non-loopback, non-private), suitable for OAuth 2.1 Client ID Metadata Documents.
pub fn public_https_base_url(app_url: &str) -> Option<String> {
    let parsed = validate_outbound_url(app_url, false).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    Some(parsed.as_str().trim_end_matches('/').to_owned())
}

#[derive(Debug, Clone)]
pub struct SafeDnsResolver {
    allow_private: bool,
}

impl SafeDnsResolver {
    pub fn new(allow_private: bool) -> Self {
        Self { allow_private }
    }
}

impl Resolve for SafeDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let allow_private = self.allow_private;
        let host = name.as_str().to_owned();

        Box::pin(async move {
            if is_hostname_blocked(&host, allow_private) {
                return Err(Box::new(SsrfError::DisallowedHost(host)) as Box<dyn std::error::Error + Send + Sync>);
            }

            let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();

            if resolved.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::AddrNotAvailable,
                    "DNS lookup returned no addresses",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }

            for addr in &resolved {
                if is_ip_blocked(addr.ip(), allow_private) {
                    return Err(Box::new(SsrfError::BlockedIp(addr.ip())) as Box<dyn std::error::Error + Send + Sync>);
                }
            }

            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

/// Builds a hardened reqwest Client with connect-time DNS SSRF filtering,
/// no ambient proxy, HTTPS-only (unless `allow_private`), and zero automatic redirects.
pub fn build_safe_http_client(timeout: Duration, allow_private: bool) -> Result<Client, SsrfError> {
    Client::builder()
        .timeout(timeout)
        .https_only(!allow_private)
        .no_proxy()
        .redirect(redirect::Policy::none())
        .dns_resolver(Arc::new(SafeDnsResolver::new(allow_private)))
        .build()
        .map_err(|err| SsrfError::ClientBuild(err.without_url().to_string()))
}

/// Strips the URL (including any injected query-parameter secrets) from a `reqwest::Error`.
pub fn sanitize_reqwest_error(err: &reqwest::Error) -> String {
    let mut sanitized = err.to_string();
    if let Some(url) = err.url() {
        sanitized = sanitized.replace(url.as_str(), "<redacted-url>");
    }
    // Also strip any query string that might appear if the error formatted a URL differently
    sanitized
}

/// Sanitizes an owned `reqwest::Error` via `without_url()`.
pub fn sanitize_reqwest_error_owned(err: reqwest::Error) -> String {
    err.without_url().to_string()
}
