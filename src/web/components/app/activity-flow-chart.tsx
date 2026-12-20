import type { inferRouterOutputs } from "@trpc/server";
import { type KeyboardEvent, useState } from "react";
import { Link } from "react-router";
import type { AppRouter } from "../../../server/router";

type Flow = inferRouterOutputs<AppRouter>["dashboard"]["show"]["flow"];
type Branch = Flow["branches"][number];

// Mid-tone hues that read on both the light and the dark card.
const BRANCH_PALETTE = [
    { stroke: "#e69c8b", active: "#d97560" },
    { stroke: "#9ab6d6", active: "#5d8ec7" },
    { stroke: "#98c4aa", active: "#4da373" },
    { stroke: "#e5be7a", active: "#d49a3a" },
    { stroke: "#b8a2d8", active: "#8d6cc0" },
    { stroke: "#a1b0ba", active: "#647987" },
] as const;

const MAX_VISIBLE_TARGETS = 3;
const MAX_ROOT_STACK_HEIGHT = 44;

const ROW_HEIGHT = 28;
const BRANCH_GAP = 16;
const VERTICAL_PAD = 18;

const VIEW_WIDTH = 920;
const ROOT_X = 24;
const ROOT_WIDTH = 104;
const ROOT_RIGHT_X = ROOT_X + ROOT_WIDTH;
const MID_X = 250;
const MID_WIDTH = 214;
const MID_RIGHT_X = MID_X + MID_WIDTH;
const TARGET_X = 616;

interface TargetRow {
    key: string;
    label: string;
    serverSlug: string | null;
    count: number;
    /** Stands for the targets that are folded away; expands them. */
    isOverflow?: boolean;
    /** Folds an expanded branch again. Has no ribbon. */
    isCollapse?: boolean;
}

interface PositionedTarget extends TargetRow {
    y: number;
    width: number;
    branchStartY: number;
}

interface PositionedBranch {
    branch: Branch;
    palette: (typeof BRANCH_PALETTE)[number];
    midY: number;
    width: number;
    rootStartY: number;
    targets: PositionedTarget[];
}

function formatTargetLabel(label: string, serverSlug: string | null, serverNames: Record<string, string>): string {
    const serverName = serverSlug ? serverNames[serverSlug] : undefined;
    if (serverName) return serverName;

    const key = (serverSlug ?? label).toLowerCase();
    if (key === "custom") return "Custom tools";
    if (key === "gateway") return "Gateway";
    if (key === "youtrack") return "YouTrack";
    if (key === "github") return "GitHub";
    return label.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function ribbonWidth(count: number, total: number): number {
    if (total <= 0) return 2;
    return Math.max(2, (count / total) * MAX_ROOT_STACK_HEIGHT);
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
    const dx = (x2 - x1) * 0.48;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function onActivateKey(activate: () => void) {
    return (event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            activate();
        }
    };
}

function targetRows(branch: Branch, expanded: boolean, serverNames: Record<string, string>): TargetRow[] {
    const visible = expanded ? branch.targets : branch.targets.slice(0, MAX_VISIBLE_TARGETS);
    const hidden = expanded ? [] : branch.targets.slice(MAX_VISIBLE_TARGETS);

    const rows: TargetRow[] = visible.map((target) => ({
        key: target.key,
        label: formatTargetLabel(target.label, target.serverSlug, serverNames),
        serverSlug: target.serverSlug,
        count: target.count,
    }));

    if (hidden.length > 0) {
        rows.push({
            key: `${branch.key}__more`,
            label: `${hidden.length} more`,
            serverSlug: null,
            count: hidden.reduce((sum, target) => sum + target.count, 0),
            isOverflow: true,
        });
    } else if (expanded && branch.targets.length > MAX_VISIBLE_TARGETS) {
        rows.push({ key: `${branch.key}__less`, label: "Show fewer", serverSlug: null, count: 0, isCollapse: true });
    }
    return rows;
}

/** Places every branch and its targets top to bottom, with ribbons stacked where they leave a card. */
function layout(flow: Flow, expandedBranches: Record<string, boolean>, serverNames: Record<string, string>) {
    let cursorY = VERTICAL_PAD;

    const branches: PositionedBranch[] = flow.branches.map((branch, index) => {
        const rows = targetRows(branch, Boolean(expandedBranches[branch.key]), serverNames);
        const blockHeight = Math.max(rows.length, 1) * ROW_HEIGHT;
        const midY = cursorY + blockHeight / 2;

        const stackHeight = rows.reduce((sum, row) => sum + (row.isCollapse ? 0 : ribbonWidth(row.count, flow.totalActions)), 0);
        let stackCursor = midY - stackHeight / 2;

        const targets = rows.map((row, rowIndex): PositionedTarget => {
            const y = cursorY + rowIndex * ROW_HEIGHT + ROW_HEIGHT / 2;
            if (row.isCollapse) return { ...row, y, width: 0, branchStartY: midY };

            const width = ribbonWidth(row.count, flow.totalActions);
            const branchStartY = stackCursor + width / 2;
            stackCursor += width;
            return { ...row, y, width, branchStartY };
        });

        cursorY += blockHeight + BRANCH_GAP;

        return {
            branch,
            palette: BRANCH_PALETTE[index % BRANCH_PALETTE.length]!,
            midY,
            width: ribbonWidth(branch.count, flow.totalActions),
            rootStartY: 0,
            targets,
        };
    });

    const height = Math.max(200, cursorY - BRANCH_GAP + VERTICAL_PAD);
    const rootY = height / 2;

    let rootCursor = rootY - branches.reduce((sum, item) => sum + item.width, 0) / 2;
    for (const item of branches) {
        item.rootStartY = rootCursor + item.width / 2;
        rootCursor += item.width;
    }

    return { branches, height, rootY };
}

/** Recent tool calls as a flow: all of them, split by who made them, split again by what they called. */
export function ActivityFlowChart({ flow, serverNames = {} }: { flow: Flow; serverNames?: Record<string, string> }) {
    const [hoveredBranch, setHoveredBranch] = useState<string | null>(null);
    const [hoveredTarget, setHoveredTarget] = useState<string | null>(null);
    const [expandedBranches, setExpandedBranches] = useState<Record<string, boolean>>({});

    if (flow.totalActions === 0 || flow.branches.length === 0) {
        return (
            <div className="flex min-h-52 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                <div className="rounded-xl border bg-muted/50 px-4 py-3 text-left">
                    <div className="text-xl font-semibold">0</div>
                    <div className="text-xs text-muted-foreground">actions</div>
                </div>
                <p className="mt-2 max-w-md text-sm text-muted-foreground">
                    Connect a machine and call tools through the unified MCP gateway to see live flows here.
                </p>
            </div>
        );
    }

    const { branches, height, rootY } = layout(flow, expandedBranches, serverNames);

    const activityPath = (branch: Branch, serverSlug: string | null = null) => {
        const params = new URLSearchParams();
        if (branch.filterValue) {
            const filter = flow.pivot === "machine" ? "machine_id" : flow.pivot === "project" ? "project_id" : "agent";
            params.set(filter, branch.filterValue);
        }
        if (serverSlug) params.set("server", serverSlug);
        const query = params.toString();
        return query ? `/activity?${query}` : "/activity";
    };

    const toggleExpanded = (branchKey: string) => setExpandedBranches((previous) => ({ ...previous, [branchKey]: !previous[branchKey] }));

    return (
        <div className="w-full overflow-x-auto px-4 pb-5">
            <svg
                viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
                className="h-auto w-full min-w-[680px] select-none"
                aria-label="Agent and MCP tool activity flow chart"
            >
                {branches.map(({ branch, palette, midY, width, rootStartY, targets }) => {
                    const stroke = hoveredBranch === branch.key ? palette.active : palette.stroke;
                    const opacity = hoveredBranch === null || hoveredBranch === branch.key ? 0.65 : 0.16;

                    return (
                        <g key={branch.key} fill="none" stroke={stroke} opacity={opacity} className="transition-opacity">
                            <path d={bezierPath(ROOT_RIGHT_X, rootStartY, MID_X, midY)} strokeWidth={width} />
                            {targets
                                .filter((target) => !target.isCollapse)
                                .map((target) => (
                                    <path
                                        key={target.key}
                                        d={bezierPath(MID_RIGHT_X, target.branchStartY, TARGET_X - 10, target.y)}
                                        strokeWidth={target.width}
                                    />
                                ))}
                        </g>
                    );
                })}

                <g transform={`translate(${ROOT_X}, ${rootY - 38})`}>
                    <rect width={ROOT_WIDTH} height={76} rx={12} className="fill-card stroke-border" strokeWidth={1} />
                    <text x={16} y={35} className="fill-foreground text-[22px] font-semibold">
                        {flow.totalActions}
                    </text>
                    <text x={16} y={55} className="fill-muted-foreground text-xs">
                        {flow.totalActions === 1 ? "action" : "actions"}
                    </text>
                </g>

                {branches.map(({ branch, palette, midY }) => {
                    const isHovered = hoveredBranch === branch.key;

                    return (
                        <Link
                            key={branch.key}
                            to={activityPath(branch)}
                            aria-label={`Filter activity by ${branch.label} (${branch.count} actions)`}
                            className="cursor-pointer outline-none"
                            onMouseEnter={() => setHoveredBranch(branch.key)}
                            onMouseLeave={() => setHoveredBranch(null)}
                            onFocus={() => setHoveredBranch(branch.key)}
                            onBlur={() => setHoveredBranch(null)}
                        >
                            <g transform={`translate(${MID_X}, ${midY - 21})`} opacity={hoveredBranch !== null && !isHovered ? 0.4 : 1}>
                                <rect
                                    width={MID_WIDTH}
                                    height={42}
                                    rx={12}
                                    className={isHovered ? "fill-card" : "fill-card stroke-border"}
                                    stroke={isHovered ? palette.active : undefined}
                                    strokeWidth={isHovered ? 1.5 : 1}
                                />
                                <circle cx={18} cy={21} r={4.5} fill={palette.active} />
                                <text x={32} y={25} className="fill-foreground text-[13px] font-medium">
                                    {truncate(branch.label, 18)}
                                </text>
                                <text
                                    x={MID_WIDTH - 14}
                                    y={25}
                                    textAnchor="end"
                                    className="fill-muted-foreground text-[13px] font-medium tabular-nums"
                                >
                                    {branch.count}
                                </text>
                            </g>
                        </Link>
                    );
                })}

                {branches.map(({ branch, palette, targets }) => (
                    // biome-ignore lint/a11y/noStaticElementInteractions: hovering only highlights the branch; the rows inside are the controls
                    <g
                        key={branch.key}
                        opacity={hoveredBranch !== null && hoveredBranch !== branch.key ? 0.35 : 1}
                        onMouseEnter={() => setHoveredBranch(branch.key)}
                        onMouseLeave={() => {
                            setHoveredBranch(null);
                            setHoveredTarget(null);
                        }}
                    >
                        {targets.map((target) => {
                            const rowKey = `${branch.key}-${target.key}`;
                            const folds = target.isOverflow || target.isCollapse;
                            const toggle = () => toggleExpanded(branch.key);
                            const transform = `translate(${TARGET_X}, ${target.y})`;
                            const highlight = {
                                className: "cursor-pointer outline-none",
                                onMouseEnter: () => setHoveredTarget(rowKey),
                                onMouseLeave: () => setHoveredTarget(null),
                                onFocus: () => {
                                    setHoveredBranch(branch.key);
                                    setHoveredTarget(rowKey);
                                },
                                onBlur: () => {
                                    setHoveredBranch(null);
                                    setHoveredTarget(null);
                                },
                            };
                            const cells = (
                                <>
                                    <rect
                                        x={-10}
                                        y={-13}
                                        width={296}
                                        height={26}
                                        rx={7}
                                        className={hoveredTarget === rowKey ? "fill-accent" : "fill-transparent"}
                                    />
                                    {!target.isCollapse && (
                                        <circle
                                            r={3.5}
                                            className={target.isOverflow ? "fill-muted-foreground" : undefined}
                                            fill={target.isOverflow ? undefined : palette.active}
                                        />
                                    )}
                                    <text
                                        x={target.isCollapse ? 0 : 14}
                                        y={4}
                                        className={
                                            folds ? "fill-muted-foreground text-xs font-medium" : "fill-foreground text-[13px] font-medium"
                                        }
                                    >
                                        {truncate(target.label, 26)}
                                    </text>
                                    {!target.isCollapse && (
                                        <text x={276} y={4} textAnchor="end" className="fill-muted-foreground text-[13px] tabular-nums">
                                            {target.count}
                                        </text>
                                    )}
                                </>
                            );

                            return folds ? (
                                // biome-ignore lint/a11y/useSemanticElements: SVG has no button element
                                <g
                                    key={target.key}
                                    transform={transform}
                                    role="button"
                                    tabIndex={0}
                                    aria-label={
                                        target.isOverflow
                                            ? `Expand ${target.label} for ${branch.label}`
                                            : `Collapse targets for ${branch.label}`
                                    }
                                    onClick={toggle}
                                    onKeyDown={onActivateKey(toggle)}
                                    {...highlight}
                                >
                                    {cells}
                                </g>
                            ) : (
                                <Link
                                    key={target.key}
                                    to={activityPath(branch, target.serverSlug)}
                                    aria-label={`Filter activity by ${branch.label} on ${target.label} (${target.count} actions)`}
                                    {...highlight}
                                >
                                    <g transform={transform}>{cells}</g>
                                </Link>
                            );
                        })}
                    </g>
                ))}
            </svg>
        </div>
    );
}
