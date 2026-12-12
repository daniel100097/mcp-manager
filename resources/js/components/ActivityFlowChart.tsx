import { router } from '@inertiajs/react';
import { useState, type KeyboardEvent } from 'react';
import type { ActivityFlowBranch, ActivityFlowData } from '../types';

const BRANCH_PALETTE = [
    { stroke: '#e69c8b', strokeActive: '#d97560', dot: '#d97560' }, // warm coral
    { stroke: '#9ab6d6', strokeActive: '#5d8ec7', dot: '#5d8ec7' }, // slate blue
    { stroke: '#98c4aa', strokeActive: '#4da373', dot: '#4da373' }, // sage
    { stroke: '#e5be7a', strokeActive: '#d49a3a', dot: '#d49a3a' }, // amber
    { stroke: '#b8a2d8', strokeActive: '#8d6cc0', dot: '#8d6cc0' }, // violet
    { stroke: '#a1b0ba', strokeActive: '#647987', dot: '#647987' }, // cool slate
];

const MAX_VISIBLE_TARGETS = 3;
const MAX_ROOT_STACK_HEIGHT = 44;

function formatTargetLabel(label: string, serverSlug: string | null, serverNames?: Record<string, string>): string {
    if (serverSlug && serverNames?.[serverSlug]) {
        return serverNames[serverSlug];
    }
    const key = (serverSlug ?? label).toLowerCase();
    if (key === 'custom') return 'Custom tools';
    if (key === 'gateway') return 'Gateway';
    if (key === 'youtrack') return 'YouTrack';
    if (key === 'github') return 'GitHub';
    return label.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function linearRibbonWidth(count: number, total: number): number {
    if (total <= 0) return 2;
    return Math.max(2, (count / total) * MAX_ROOT_STACK_HEIGHT);
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
    const dx = (x2 - x1) * 0.48;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function onActivateKey(fn: () => void) {
    return (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fn();
        }
    };
}

export default function ActivityFlowChart({
    flow,
    serverNames,
}: {
    flow: ActivityFlowData;
    serverNames?: Record<string, string>;
}) {
    const [hoveredBranch, setHoveredBranch] = useState<string | null>(null);
    const [hoveredTargetKey, setHoveredTargetKey] = useState<string | null>(null);
    const [expandedBranches, setExpandedBranches] = useState<Record<string, boolean>>({});

    if (flow.total_actions === 0 || flow.branches.length === 0) {
        return (
            <div className="flex min-h-[210px] flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                <div className="rounded-xl bg-canvas px-4 py-3 text-left shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                    <div className="text-xl font-semibold text-zinc-950">0</div>
                    <div className="text-xs text-zinc-500">actions</div>
                </div>
                <p className="mt-2 max-w-md text-[13px] text-zinc-500">
                    Connect a machine and call tools through the unified MCP gateway to see live flows here.
                </p>
            </div>
        );
    }

    const rowHeight = 28;
    const branchGap = 16;
    const topPad = 18;
    const bottomPad = 18;

    interface PositionedTarget {
        key: string;
        label: string;
        serverSlug: string | null;
        count: number;
        y: number;
        width: number;
        branchStartY: number;
        isOverflow?: boolean;
        isCollapse?: boolean;
    }

    interface PositionedBranch {
        branch: ActivityFlowBranch;
        colorIdx: number;
        midY: number;
        width: number;
        rootStartY: number;
        targets: PositionedTarget[];
    }

    let cursorY = topPad;
    const positioned: PositionedBranch[] = flow.branches.map((branch, idx) => {
        const expanded = Boolean(expandedBranches[branch.key]);
        const hasOverflow = branch.targets.length > MAX_VISIBLE_TARGETS;
        const visible = expanded ? branch.targets : branch.targets.slice(0, MAX_VISIBLE_TARGETS);
        const hiddenCount = expanded ? 0 : Math.max(0, branch.targets.length - MAX_VISIBLE_TARGETS);
        const hiddenActions = expanded
            ? 0
            : branch.targets.slice(MAX_VISIBLE_TARGETS).reduce((acc, item) => acc + item.count, 0);

        const rawItems: Array<{
            key: string;
            label: string;
            serverSlug: string | null;
            count: number;
            isOverflow?: boolean;
            isCollapse?: boolean;
        }> = visible.map((t) => ({
            key: t.key,
            label: formatTargetLabel(t.label, t.server_slug, serverNames),
            serverSlug: t.server_slug,
            count: t.count,
        }));

        if (hiddenCount > 0) {
            rawItems.push({
                key: `${branch.key}__more`,
                label: `${hiddenCount} more`,
                serverSlug: null,
                count: hiddenActions,
                isOverflow: true,
            });
        } else if (expanded && hasOverflow) {
            rawItems.push({
                key: `${branch.key}__less`,
                label: 'Show fewer',
                serverSlug: null,
                count: 0,
                isCollapse: true,
            });
        }

        const blockHeight = Math.max(rawItems.length, 1) * rowHeight;
        const midY = cursorY + blockHeight / 2;

        // Compute stacked ribbon offsets leaving the right edge of the branch card.
        const ribbonItems = rawItems.filter((item) => !item.isCollapse);
        const targetWidths = ribbonItems.map((item) => linearRibbonWidth(item.count, flow.total_actions));
        const totalTargetStack = targetWidths.reduce((a, b) => a + b, 0);
        let targetStackCursor = midY - totalTargetStack / 2;
        let ribbonIdx = 0;

        const items: PositionedTarget[] = rawItems.map((item, tIdx) => {
            const y = cursorY + tIdx * rowHeight + rowHeight / 2;
            if (item.isCollapse) {
                return { ...item, y, width: 0, branchStartY: midY };
            }
            const w = targetWidths[ribbonIdx++];
            const branchStartY = targetStackCursor + w / 2;
            targetStackCursor += w;
            return { ...item, y, width: w, branchStartY };
        });

        cursorY += blockHeight + branchGap;

        return {
            branch,
            colorIdx: idx % BRANCH_PALETTE.length,
            midY,
            width: linearRibbonWidth(branch.count, flow.total_actions),
            rootStartY: 0,
            targets: items,
        };
    });

    const totalHeight = Math.max(200, cursorY - branchGap + bottomPad);
    const rootY = totalHeight / 2;

    // Stack branch ribbons neatly along the right edge of the root card.
    const totalRootStack = positioned.reduce((acc, item) => acc + item.width, 0);
    let rootStackCursor = rootY - totalRootStack / 2;
    for (const item of positioned) {
        item.rootStartY = rootStackCursor + item.width / 2;
        rootStackCursor += item.width;
    }

    const rootX = 24;
    const rootW = 104;
    const rootRightX = rootX + rootW;
    const midX = 250;
    const midW = 214;
    const midRightX = midX + midW;
    const targetX = 616;
    const viewW = 920;

    const navigateBranch = (branch: ActivityFlowBranch) => {
        if (!branch.filter_value) {
            router.get('/activity');
            return;
        }
        const param =
            flow.pivot === 'machine'
                ? { machine_id: branch.filter_value }
                : flow.pivot === 'project'
                  ? { project_id: branch.filter_value }
                  : { agent: branch.filter_value };
        router.get('/activity', param);
    };

    const navigateTarget = (branch: ActivityFlowBranch, serverSlug: string | null) => {
        const params: Record<string, string> = {};
        if (branch.filter_value) {
            if (flow.pivot === 'machine') params.machine_id = branch.filter_value;
            else if (flow.pivot === 'project') params.project_id = branch.filter_value;
            else params.agent = branch.filter_value;
        }
        if (serverSlug) params.server = serverSlug;
        router.get('/activity', params);
    };

    const toggleExpand = (branchKey: string) => {
        setExpandedBranches((prev) => ({
            ...prev,
            [branchKey]: !prev[branchKey],
        }));
    };

    return (
        <div className="w-full overflow-x-auto px-4 pb-5">
            <svg
                viewBox={`0 0 ${viewW} ${totalHeight}`}
                className="h-auto w-full min-w-[680px] select-none"
                aria-label="Agent and MCP tool activity flow chart"
            >
                {/* Ribbons: Root -> Middle & Middle -> Right */}
                {positioned.map(({ branch, colorIdx, midY, width, rootStartY, targets }) => {
                    const palette = BRANCH_PALETTE[colorIdx];
                    const isActive = hoveredBranch === null || hoveredBranch === branch.key;
                    const strokeColor = hoveredBranch === branch.key ? palette.strokeActive : palette.stroke;
                    const opacity = isActive ? 0.65 : 0.16;

                    return (
                        <g key={`ribbons-${branch.key}`} style={{ transition: 'opacity 150ms' }}>
                            <path
                                d={bezierPath(rootRightX, rootStartY, midX, midY)}
                                fill="none"
                                stroke={strokeColor}
                                strokeWidth={width}
                                strokeLinecap="butt"
                                opacity={opacity}
                            />
                            {targets
                                .filter((target) => !target.isCollapse)
                                .map((target) => (
                                    <path
                                        key={`r-${branch.key}-${target.key}`}
                                        d={bezierPath(midRightX, target.branchStartY, targetX - 10, target.y)}
                                        fill="none"
                                        stroke={strokeColor}
                                        strokeWidth={target.width}
                                        strokeLinecap="butt"
                                        opacity={opacity}
                                    />
                                ))}
                        </g>
                    );
                })}

                {/* Root node (Left) */}
                <g transform={`translate(${rootX}, ${rootY - 38})`}>
                    <rect width={rootW} height={76} rx={12} fill="#ffffff" stroke="rgba(0,0,0,0.08)" strokeWidth={1} />
                    <text
                        x={16}
                        y={35}
                        className="fill-zinc-950 text-[22px] font-semibold"
                        style={{ fontFamily: 'inherit' }}
                    >
                        {flow.total_actions}
                    </text>
                    <text x={16} y={55} className="fill-zinc-500 text-xs" style={{ fontFamily: 'inherit' }}>
                        {flow.total_actions === 1 ? 'action' : 'actions'}
                    </text>
                </g>

                {/* Middle column nodes */}
                {positioned.map(({ branch, colorIdx, midY }) => {
                    const palette = BRANCH_PALETTE[colorIdx];
                    const isDimmed = hoveredBranch !== null && hoveredBranch !== branch.key;
                    const activate = () => navigateBranch(branch);
                    return (
                        <g
                            key={`mid-${branch.key}`}
                            transform={`translate(${midX}, ${midY - 21})`}
                            role="link"
                            tabIndex={0}
                            aria-label={`Filter activity by ${branch.label} (${branch.count} actions)`}
                            className="cursor-pointer outline-none focus-visible:opacity-100"
                            opacity={isDimmed ? 0.4 : 1}
                            onMouseEnter={() => setHoveredBranch(branch.key)}
                            onMouseLeave={() => setHoveredBranch(null)}
                            onFocus={() => setHoveredBranch(branch.key)}
                            onBlur={() => setHoveredBranch(null)}
                            onClick={activate}
                            onKeyDown={onActivateKey(activate)}
                        >
                            <rect
                                width={midW}
                                height={42}
                                rx={12}
                                fill="#ffffff"
                                stroke={hoveredBranch === branch.key ? palette.strokeActive : 'rgba(0,0,0,0.08)'}
                                strokeWidth={hoveredBranch === branch.key ? 1.5 : 1}
                            />
                            <circle cx={18} cy={21} r={4.5} fill={palette.dot} />
                            <text
                                x={32}
                                y={25}
                                className="fill-zinc-950 text-[13px] font-medium"
                                style={{ fontFamily: 'inherit' }}
                            >
                                {branch.label.length > 18 ? `${branch.label.slice(0, 17)}…` : branch.label}
                            </text>
                            <text
                                x={midW - 14}
                                y={25}
                                textAnchor="end"
                                className="fill-zinc-500 text-[13px] font-medium tabular-nums"
                                style={{ fontFamily: 'inherit' }}
                            >
                                {branch.count}
                            </text>
                        </g>
                    );
                })}

                {/* Right column targets */}
                {positioned.map(({ branch, colorIdx, targets }) => {
                    const palette = BRANCH_PALETTE[colorIdx];
                    const isDimmed = hoveredBranch !== null && hoveredBranch !== branch.key;
                    return (
                        <g
                            key={`targets-${branch.key}`}
                            opacity={isDimmed ? 0.35 : 1}
                            onMouseEnter={() => setHoveredBranch(branch.key)}
                            onMouseLeave={() => {
                                setHoveredBranch(null);
                                setHoveredTargetKey(null);
                            }}
                        >
                            {targets.map((target) => {
                                const rowKey = `${branch.key}-${target.key}`;
                                const isRowHovered = hoveredTargetKey === rowKey;
                                const activate = () => {
                                    if (target.isOverflow || target.isCollapse) {
                                        toggleExpand(branch.key);
                                    } else {
                                        navigateTarget(branch, target.serverSlug);
                                    }
                                };

                                return (
                                    <g
                                        key={`t-${rowKey}`}
                                        transform={`translate(${targetX}, ${target.y})`}
                                        role={target.isOverflow || target.isCollapse ? 'button' : 'link'}
                                        tabIndex={0}
                                        aria-label={
                                            target.isOverflow
                                                ? `Expand ${target.label} for ${branch.label}`
                                                : target.isCollapse
                                                  ? `Collapse targets for ${branch.label}`
                                                  : `Filter activity by ${branch.label} on ${target.label} (${target.count} actions)`
                                        }
                                        className="cursor-pointer outline-none"
                                        onMouseEnter={() => setHoveredTargetKey(rowKey)}
                                        onMouseLeave={() => setHoveredTargetKey(null)}
                                        onFocus={() => {
                                            setHoveredBranch(branch.key);
                                            setHoveredTargetKey(rowKey);
                                        }}
                                        onBlur={() => {
                                            setHoveredBranch(null);
                                            setHoveredTargetKey(null);
                                        }}
                                        onClick={activate}
                                        onKeyDown={onActivateKey(activate)}
                                    >
                                        <rect
                                            x={-10}
                                            y={-13}
                                            width={296}
                                            height={26}
                                            rx={7}
                                            fill={isRowHovered ? '#f4f4f5' : 'transparent'}
                                        />
                                        {!target.isCollapse && (
                                            <circle
                                                cx={0}
                                                cy={0}
                                                r={3.5}
                                                fill={target.isOverflow ? '#71717a' : palette.dot}
                                            />
                                        )}
                                        <text
                                            x={target.isCollapse ? 0 : 14}
                                            y={4}
                                            className={
                                                target.isOverflow || target.isCollapse
                                                    ? 'fill-zinc-500 text-xs font-medium'
                                                    : 'fill-zinc-900 text-[13px] font-medium'
                                            }
                                            style={{ fontFamily: 'inherit' }}
                                        >
                                            {target.label.length > 26 ? `${target.label.slice(0, 25)}…` : target.label}
                                        </text>
                                        {!target.isCollapse && (
                                            <text
                                                x={276}
                                                y={4}
                                                textAnchor="end"
                                                className="fill-zinc-500 text-[13px] tabular-nums"
                                                style={{ fontFamily: 'inherit' }}
                                            >
                                                {target.count}
                                            </text>
                                        )}
                                    </g>
                                );
                            })}
                        </g>
                    );
                })}
            </svg>
        </div>
    );
}
