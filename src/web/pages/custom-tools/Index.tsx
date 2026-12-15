import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { Code2, Play, Plus, Trash2, Upload } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { PageHeader } from "@/components/app/page-header";
import { ToneBadge } from "@/components/app/tone";
import { type TestableTool, ToolTesterDrawer } from "@/components/app/tool-tester-drawer";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useActionHandlers } from "@/lib/actions";
import { useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type CustomTool = inferRouterOutputs<AppRouter>["customTools"]["list"]["tools"][number];

function ToolRow({ tool, onTest, onDelete }: { tool: CustomTool; onTest: (tool: TestableTool) => void; onDelete: () => void }) {
    const trpc = useTRPC();
    const update = useMutation(trpc.customTools.update.mutationOptions({ ...useActionHandlers() }));
    const editPage = `/custom-tools/${tool.id}`;

    return (
        <li className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <Link to={editPage} className="font-medium hover:underline">
                        {tool.name}
                    </Link>
                    <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs break-all">{tool.exposedName}</code>
                    {!tool.isEnabled && <ToneBadge tone="red">Disabled</ToneBadge>}
                    {tool.uploadFields.length > 0 && (
                        <ToneBadge>
                            <Upload />
                            File upload
                        </ToneBadge>
                    )}
                    {tool.credentialCount > 0 && (
                        <ToneBadge>
                            {tool.credentialCount} {tool.credentialCount === 1 ? "credential" : "credentials"}
                        </ToneBadge>
                    )}
                </div>
                <p className="mt-1 line-clamp-1 text-xs text-muted-foreground">{tool.description}</p>
                {tool.allowedHosts.length > 0 && (
                    <p className="mt-1 font-mono text-xs break-all text-muted-foreground">Hosts: {tool.allowedHosts.join(", ")}</p>
                )}
            </div>

            <div className="flex items-center gap-2">
                <Switch
                    checked={tool.isEnabled}
                    onCheckedChange={(isEnabled) => update.mutate({ id: tool.id, isEnabled })}
                    aria-label={`Toggle ${tool.name}`}
                />
                <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                        onTest({
                            targetKind: "custom_tool",
                            targetId: tool.id,
                            name: tool.exposedName,
                            description: tool.description,
                            inputSchema: tool.inputSchema,
                            readOnlyHint: false,
                        })
                    }
                >
                    <Play className="size-3" />
                    Test
                </Button>
                <Button asChild size="sm" variant="outline">
                    <Link to={editPage}>Edit</Link>
                </Button>
                <Button
                    size="icon-sm"
                    variant="ghost"
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    aria-label={`Delete ${tool.name}`}
                    onClick={onDelete}
                >
                    <Trash2 className="size-3.5" />
                </Button>
            </div>
        </li>
    );
}

export function CustomToolsIndex() {
    const trpc = useTRPC();
    const list = useQuery(trpc.customTools.list.queryOptions());
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [deletingTool, setDeletingTool] = useState<CustomTool | null>(null);

    const remove = useMutation(trpc.customTools.delete.mutationOptions({ ...useActionHandlers(), onSettled: () => setDeletingTool(null) }));
    const tools = list.data?.tools ?? [];

    return (
        <>
            <PageHeader
                title="Custom tools"
                subtitle="Sandboxed JavaScript tools with opaque host-scoped credentials and staged file upload support."
                actions={
                    <Button asChild>
                        <Link to="/custom-tools/create">
                            <Plus className="size-4" />
                            New custom tool
                        </Link>
                    </Button>
                }
            />

            {list.isPending ? (
                <Skeleton className="h-48 rounded-xl" />
            ) : (
                <Card className="gap-0 py-0">
                    {tools.length === 0 ? (
                        <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                            <span className="flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                                <Code2 className="size-5" />
                            </span>
                            <div>
                                <p className="font-medium">No custom tools yet</p>
                                <p className="mt-1 max-w-md text-sm text-muted-foreground">
                                    Write a lightweight JS tool to bridge gaps in upstream MCP servers (such as multipart file uploads to
                                    YouTrack) without ever exposing API tokens to agents.
                                </p>
                            </div>
                            <Button asChild className="mt-1">
                                <Link to="/custom-tools/create">
                                    <Plus className="size-4" />
                                    Create your first custom tool
                                </Link>
                            </Button>
                        </div>
                    ) : (
                        <ul className="divide-y">
                            {tools.map((tool) => (
                                <ToolRow key={tool.id} tool={tool} onTest={setTestingTool} onDelete={() => setDeletingTool(tool)} />
                            ))}
                        </ul>
                    )}
                </Card>
            )}

            <ConfirmDialog
                open={deletingTool !== null}
                title={`Delete "${deletingTool?.name ?? "custom tool"}"?`}
                description="This permanently removes the custom tool, its credential bindings, and every machine or project assignment."
                confirmLabel="Delete custom tool"
                pending={remove.isPending}
                onConfirm={() => {
                    if (deletingTool) remove.mutate({ id: deletingTool.id });
                }}
                onCancel={() => setDeletingTool(null)}
            />

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </>
    );
}
