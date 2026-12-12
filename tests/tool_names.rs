use std::collections::HashSet;

use app::actions::mcp_servers::save_listed_tools;
use app::models::{AuthInjectionConfig, McpServer, McpTool, NamedTool, User, exposed_tool_names};
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use rmcp::model::Tool;
use serde_json::{Map, json};

/// Names tools of servers without a tool prefix, given as `(server slug, tool)`.
fn names(tools: &[(&str, &str)], taken: &[&str]) -> Vec<String> {
    let unprefixed: Vec<(&str, &str, &str)> = tools.iter().map(|(slug, tool)| (*slug, "", *tool)).collect();
    names_with_prefixes(&unprefixed, taken)
}

/// Names tools given as `(server slug, tool prefix, tool)`.
fn names_with_prefixes(tools: &[(&str, &str, &str)], taken: &[&str]) -> Vec<String> {
    let to_name: Vec<NamedTool<'_>> = tools
        .iter()
        .map(|(server_slug, tool_prefix, upstream_name)| NamedTool {
            server_slug,
            tool_prefix,
            upstream_name,
        })
        .collect();
    let taken: HashSet<String> = taken.iter().map(|name| (*name).to_owned()).collect();

    exposed_tool_names(&to_name, &taken)
}

async fn server(user: &User, slug: &str) -> laravel::Result<McpServer> {
    create!(McpServer {
        user_id: user.id,
        name: slug,
        slug: slug,
        endpoint_url: "https://mcp.example.com/mcp",
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await
}

async fn tool_names(server: &McpServer) -> laravel::Result<Vec<String>> {
    let tools = McpTool::query()
        .filter(McpTool::mcp_server_id.eq(server.id))
        .order_by(McpTool::upstream_name.asc())
        .get()
        .await?;

    Ok(tools.into_iter().map(|tool| tool.exposed_name).collect())
}

fn listed(tool_names: &[&str]) -> Vec<Tool> {
    tool_names
        .iter()
        .map(|name| Tool::new((*name).to_owned(), "A tool", Map::new()))
        .collect()
}

#[test]
fn tools_keep_their_own_name_unless_several_servers_have_it() {
    assert_eq!(
        names(
            &[
                ("hostunlimited_netbird", "netbird-api.request"),
                ("youtrack", "list_issues"),
                ("linear", "list_issues"),
                ("linear", "create_issue"),
            ],
            &[]
        ),
        [
            "netbird_api_request",
            "youtrack__list_issues",
            "linear__list_issues",
            "create_issue"
        ]
    );

    // A name that is in use elsewhere counts like a second tool of that name.
    assert_eq!(names(&[("vault", "echo")], &["echo"]), ["vault__echo"]);
}

#[test]
fn a_server_with_a_tool_prefix_has_all_its_tools_named_after_it() {
    assert_eq!(
        names_with_prefixes(
            &[
                ("playwright", "pw", "browser_navigate"),
                ("playwright", "pw", "browser_click"),
                // SigNoz names its tools itself, so it is left without a prefix.
                ("signoz", "", "signoz_aggregate_traces"),
                // A prefixed tool never competes with an unprefixed one of the same name.
                ("other_browser", "", "browser_click"),
            ],
            &[]
        ),
        [
            "pw__browser_navigate",
            "pw__browser_click",
            "signoz_aggregate_traces",
            "browser_click"
        ]
    );

    // A long prefix gives way to the tool name like a slug does.
    assert_eq!(
        names_with_prefixes(&[("nb", "hostunlimited_netbird", "netbird_api_request")], &[]),
        ["hostunlimited__netbird_api_request"]
    );
}

#[test]
fn a_prefix_that_does_not_fit_is_shortened_before_the_tool_name_is() {
    let taken = ["netbird_api_request", "netbird_api_list_setup_keys"];

    // Two characters too long: the prefix falls back to its first whole word.
    assert_eq!(
        names(&[("hostunlimited_netbird", "netbird_api_request")], &taken),
        ["hostunlimited__netbird_api_request"]
    );

    // A prefix without a usable word break is simply cut.
    assert_eq!(
        names(&[("hostunlimitednetbird", "netbird_api_list_setup_keys")], &taken),
        ["hostunlimit__netbird_api_list_setup_keys"]
    );

    // A shortened prefix never becomes one the gateway reserves for its own tools.
    let reserved = names(
        &[("custom_search_engine", "a_tool_name_that_is_rather_long")],
        &["a_tool_name_that_is_rather_long"],
    );
    assert!(reserved[0].starts_with("custom_search_engine__"), "{reserved:?}");
    assert!(reserved[0].len() <= 40);
}

#[test]
fn a_tool_name_too_long_to_keep_is_cut_and_stays_unique() {
    let long = "netbird_api_list_all_setup_keys_for_account";
    let named = names(&[("hostunlimited_netbird", long)], &[]);

    assert_eq!(named[0].len(), 40);
    assert!(named[0].starts_with("hostunlimite__netbird_api_list_al"), "{named:?}");
    assert_eq!(named, names(&[("hostunlimited_netbird", long)], &[]));
}

#[laravel::test]
async fn servers_sharing_a_tool_name_both_get_their_prefix_until_only_one_is_left(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let youtrack = server(&user, "youtrack").await?;
    let linear = server(&user, "linear").await?;

    save_listed_tools(youtrack.clone(), listed(&["get_issue", "list_issues"]), None).await?;
    assert_eq!(tool_names(&youtrack).await?, ["get_issue", "list_issues"]);

    // A toggle the user set must survive the rename that the second server causes.
    let mut list_issues = McpTool::first_where(McpTool::exposed_name.eq("list_issues"))
        .await?
        .expect("tool synced");
    update!(list_issues { is_enabled: false }).await?;

    save_listed_tools(linear.clone(), listed(&["list_issues", "create_issue"]), None).await?;
    assert_eq!(tool_names(&youtrack).await?, ["get_issue", "youtrack__list_issues"]);
    assert_eq!(tool_names(&linear).await?, ["create_issue", "linear__list_issues"]);
    assert!(!McpTool::find_or_fail(list_issues.id).await?.is_enabled);

    // Another user's tools of the same name do not count.
    let other_user = User::factory().create().await?;
    let other_server = server(&other_user, "tracker").await?;
    save_listed_tools(other_server.clone(), listed(&["get_issue"]), None).await?;
    assert_eq!(tool_names(&other_server).await?, ["get_issue"]);
    assert_eq!(tool_names(&youtrack).await?, ["get_issue", "youtrack__list_issues"]);

    app.delete(format!("/mcp-servers/{}", linear.id))
        .acting_as(&user)
        .await
        .assert_redirect();
    assert_eq!(tool_names(&youtrack).await?, ["get_issue", "list_issues"]);

    Ok(())
}

#[laravel::test]
async fn syncing_renames_tools_stored_under_the_old_prefixed_names(_app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let netbird = server(&user, "hostunlimited_netbird").await?;
    for (upstream_name, exposed_name) in [
        ("netbird_api_request", "hostunlimited_netbird__netbird_ap_3cf924"),
        ("list_peers", "hostunlimited_netbird__list_peers"),
    ] {
        create!(McpTool {
            user_id: user.id,
            mcp_server_id: netbird.id,
            upstream_name: upstream_name,
            exposed_name: exposed_name,
            raw_definition: json!({ "name": upstream_name, "inputSchema": { "type": "object" } }),
            last_seen_at: laravel::now(),
        })
        .await?;
    }

    let tools = ["netbird_api_request", "list_peers"];
    save_listed_tools(netbird.clone(), listed(&tools), None).await?;
    assert_eq!(tool_names(&netbird).await?, ["list_peers", "netbird_api_request"]);

    // Names that already follow the rules are left alone.
    save_listed_tools(netbird.clone(), listed(&tools), None).await?;
    assert_eq!(tool_names(&netbird).await?, ["list_peers", "netbird_api_request"]);

    Ok(())
}

#[laravel::test]
async fn a_servers_tool_prefix_is_set_changed_and_cleared_on_the_server(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let playwright = server(&user, "playwright").await?;
    let other = server(&user, "tracker").await?;
    save_listed_tools(playwright.clone(), listed(&["browser_click", "browser_navigate"]), None).await?;
    assert_eq!(tool_names(&playwright).await?, ["browser_click", "browser_navigate"]);

    for rejected in ["custom", "9lives", "mcp-manager"] {
        app.put(format!("/mcp-servers/{}/tool-prefix", playwright.id))
            .acting_as(&user)
            .form([("tool_prefix", rejected)])
            .await
            .assert_invalid(&["tool_prefix"]);
    }

    app.put(format!("/mcp-servers/{}/tool-prefix", playwright.id))
        .acting_as(&user)
        .form([("tool_prefix", "PW")])
        .await
        .assert_redirect();
    assert_eq!(McpServer::find_or_fail(playwright.id).await?.tool_prefix, "pw");
    assert_eq!(
        tool_names(&playwright).await?,
        ["pw__browser_click", "pw__browser_navigate"]
    );

    // Tools found later get the prefix as well.
    save_listed_tools(
        McpServer::find_or_fail(playwright.id).await?,
        listed(&["browser_click", "browser_navigate", "browser_type"]),
        None,
    )
    .await?;
    assert_eq!(tool_names(&playwright).await?[2], "pw__browser_type");

    // A prefix tells servers apart, so two servers can not share one.
    app.put(format!("/mcp-servers/{}/tool-prefix", other.id))
        .acting_as(&user)
        .form([("tool_prefix", "pw")])
        .await
        .assert_invalid(&["tool_prefix"]);

    let stranger = User::factory().create().await?;
    app.put(format!("/mcp-servers/{}/tool-prefix", playwright.id))
        .acting_as(&stranger)
        .form([("tool_prefix", "mine")])
        .await
        .assert_not_found();

    app.put(format!("/mcp-servers/{}/tool-prefix", playwright.id))
        .acting_as(&user)
        .form([("tool_prefix", "")])
        .await
        .assert_redirect();
    assert_eq!(McpServer::find_or_fail(playwright.id).await?.tool_prefix, "");
    assert_eq!(tool_names(&playwright).await?[0], "browser_click");

    // The prefix can also be given when the server is added.
    app.post("/mcp-servers")
        .acting_as(&user)
        .form([
            ("name", "Grafana"),
            ("endpoint_url", "https://grafana.example.com/mcp"),
            ("auth_mode", "none"),
            ("tool_prefix", "graf"),
        ])
        .await
        .assert_redirect();
    let grafana = McpServer::first_where(McpServer::slug.eq("grafana"))
        .await?
        .expect("server created");
    assert_eq!(grafana.tool_prefix, "graf");

    Ok(())
}
