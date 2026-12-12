use std::collections::HashSet;

use app::actions::mcp_servers::save_listed_tools;
use app::models::{AuthInjectionConfig, McpServer, McpTool, NamedTool, User, exposed_tool_names};
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use rmcp::model::Tool;
use serde_json::{Map, json};

fn names(tools: &[(&str, &str)], taken: &[&str]) -> Vec<String> {
    let to_name: Vec<NamedTool<'_>> = tools
        .iter()
        .map(|(server_slug, upstream_name)| NamedTool {
            server_slug,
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
