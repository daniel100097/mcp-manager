import { router } from '@inertiajs/react';
import { useState } from 'react';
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

function ribbonWidth(count: number, total: number): number {
    if (total <= 0) return 2;
    const ratio = count / total;
    return Math.max(1.8, Math.min(18, 1.8 + ratio * 16.2));
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
    const dx = (x2 - x1) * 0.48;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export default function ActivityFlowChart({ flow }: { flow: ActivityFlowData }) {
    const [hoveredBranch, setHoveredBranch] = useState<string | null>(null);
    const [expandedBranches, setExpandedBranches] = useState<Record<string, boolean>>({});

    if (flow.total_actions === 0 || flow.branches.length === 0) {
        return (
            <div className="flex min-h-[210px] flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                <div className="rounded-xl bg-[#f7f7f8] px-4 py-3 text-left shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                    <div className="text-xl font-semibold text-zinc-950">0</div>
                    <div className="text-xs text-zinc-400">actions</div>
                </div>
                <p className="mt-2 max-w-md text-[13px] text-zinc-500">
                    Connect a machine and call tools through the unified MCP gateway to see live
                    flows here.
                </p>
            </div>
        );
    }

    const rowHeight = 32;
    const branchGap = 18;
    const topPad = 20;
    const bottomPad = 20;

    interface PositionedTarget {
        key: string;
        label: string;
        serverSlug: string | null;
        count: number;
        y: number;
        isOverflow?: boolean;
    }

    interface PositionedBranch {
        branch: ActivityFlowBranch;
        colorIdx: number;
        midY: number;
        targets: PositionedTarget[];
    }

    let cursorY = topPad;
    const positioned: PositionedBranch[] = flow.branches.map((branch, idx) => {
        const expanded = Boolean(expandedBranches[branch.key]);
        const visible = expanded
            ? branch.targets
            : branch.targets.slice(0, MAX_VISIBLE_TARGETS);
        const hiddenCount = expanded ? 0 : Math.max(0, branch.targets.length - MAX_VISIBLE_TARGETS);
        const hiddenActions = expanded
            ? 0
            : branch.targets
                  .slice(MAX_VISIBLE_TARGETS)
                  .reduce((acc, item) => acc + item.count, 0);

        const items: PositionedTarget[] = visible.map((t, tIdx) => ({
            key: t.key,
            label: t.label,
            serverSlug: t.server_slug,
            count: t.count,
            y: cursorY + tIdx * rowHeight + rowHeight / 2,
        }));

        if (hiddenCount > 0) {
            items.push({
                key: `${branch.key}__more`,
                label: `${hiddenCount} more`,
                serverSlug: null,
                count: hiddenActions,
                y: cursorY + visible.length * rowHeight + rowHeight / 2,
                isOverflow: true,
            });
        }

        const blockHeight = Math.max(items.length, 1) * rowHeight;
        const midY = cursorY + blockHeight / 2;
        cursorY += blockHeight + branchGap;

        return {
            branch,
            colorIdx: idx % BRANCH_PALETTE.length,
            midY,
            targets: items,
        };
    });

    const totalHeight = Math.max(210, cursorY - branchGap + bottomPad);
    const rootY = totalHeight / 2;

    // Coordinates in a responsive 920px viewBox
    const rootX = 24;
    const rootW = 104;
    const rootRightX = rootX + rootW;
    const midX = 250;
    const midW = 210;
    const midRightX = midX + midW;
    const targetX = 620;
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

    return (
        <div className="w-full overflow-x-auto px-4 pb-5">
            <svg
                viewBox={`0 0 ${viewW} ${totalHeight}`}
                className="h-auto w-full min-w-[680px] select-none"
                role="img"
                aria-label="Agent and MCP tool activity flow chart"
            >
                {/* Ribbons: Root -> Middle & Middle -> Right */}
                {positioned.map(({ branch, colorIdx, midY, targets }) => {
                    const palette = BRANCH_PALETTE[colorIdx];
                    const isActive = hoveredBranch === null || hoveredBranch === branch.key;
                    const strokeColor =
                        hoveredBranch === branch.key ? palette.strokeActive : palette.stroke;
                    const opacity = isActive ? 0.68 : 0.18;

                    return (
                        <g key={`ribbons-${branch.key}`} style={{ transition: 'opacity 150ms' }}>
                            <path
                                d={bezierPath(rootRightX, rootY, midX, midY)}
                                fill="none"
                                stroke={strokeColor}
                                strokeWidth={ribbonWidth(branch.count, flow.total_actions)}
                                strokeLinecap="round"
                                opacity={opacity}
                            />
                            {targets.map((target) => (
                                <path
                                    key={`r-${branch.key}-${target.key}`}
                                    d={bezierPath(midRightX, midY, targetX - 8, target.y)}
                                    fill="none"
                                    stroke={strokeColor}
                                    strokeWidth={ribbonWidth(target.count, flow.total_actions)}
                                    strokeLinecap="round"
                                    opacity={opacity}
                                />
                            ))}
                        </g>
                    );
                })}

                {/* Root node (Left) */}
                <g transform={`translate(${rootX}, ${rootY - 38})`}>
                    <rect
                        width={rootW}
                        height={76}
                        rx={14}
                        fill="#ffffff"
                        stroke="rgba(0,0,0,0.08)"
                        strokeWidth={1}
                    />
                    <text
                        x={16}
                        y={35}
                        className="fill-zinc-950 text-[22px] font-semibold"
                        style={{ fontFamily: 'inherit' }}
                    >
                        {flow.total_actions}
                    </text>
                    <text
                        x={16}
                        y={56}
                        className="fill-zinc-400 text-[12.5px]"
                        style={{ fontFamily: 'inherit' }}
                    >
                        {flow.total_actions === 1 ? 'action' : 'actions'}
                    </text>
                </g>

                {/* Middle column nodes */}
                {positioned.map(({ branch, colorIdx, midY }) => {
                    const palette = BRANCH_PALETTE[colorIdx];
                    const isDimmed = hoveredBranch !== null && hoveredBranch !== branch.key;
                    return (
                        <g
                            key={`mid-${branch.key}`}
                            transform={`translate(${midX}, ${midY - 21})`}
                            className="cursor-pointer"
                            opacity={isDimmed ? 0.4 : 1}
                            onMouseEnter={() => setHoveredBranch(branch.key)}
                            onMouseLeave={() => setHoveredBranch(null)}
                            onClick={() => navigateBranch(branch)}
                        >
                            <rect
                                width={midW}
                                height={42}
                                rx={12}
                                fill="#ffffff"
                                stroke={
                                    hoveredBranch === branch.key
                                        ? palette.strokeActive
                                        : 'rgba(0,0,0,0.08)'
                                }
                                strokeWidth={1}
                            />
                            <circle cx={18} cy={21} r={4.5} fill={palette.dot} />
                            <text
                                x={32}
                                y={25}
                                className="fill-zinc-950 text-[13.5px] font-medium"
                                style={{ fontFamily: 'inherit' }}
                            >
                                {branch.label.length > 18
                                    ? `${branch.label.slice(0, 17)}…`
                                    : branch.label}
                            </text>
                            <text
                                x={midW - 14}
                                y={25}
                                textAnchor="end"
                                className="fill-zinc-400 text-[13px] font-medium"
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
                            onMouseLeave={() => setHoveredBranch(null)}
                        >
                            {targets.map((target) => (
                                <g
                                    key={`t-${branch.key}-${target.key}`}
                                    transform={`translate(${targetX}, ${target.y})`}
                                    className="cursor-pointer"
                                    onClick={() => {
                                        if (target.isOverflow) {
                                            setExpandedBranches((prev) => ({
                                                ...prev,
                                                [branch.key]: !prev[branch.key],
                                            }));
                                        } else {
                                            navigateTarget(branch, target.serverSlug);
                                        }
                                    }}
                                >
                                    <circle
                                        cx={0}
                                        cy={0}
                                        r={3.5}
                                        fill={target.isOverflow ? '#a1a1aa' : palette.dot}
                                    />
                                    <text
                                        x={14}
                                        y={4}
                                        className={
                                            target.isOverflow
                                                ? 'fill-zinc-500 text-[13px] font-medium'
                                                : 'fill-zinc-900 text-[13.5px] font-medium'
                                        }
                                        style={{ fontFamily: 'inherit' }}
                                    >
                                        {target.label.length > 26
                                            ? `${target.label.slice(0, 25)}…`
                                            : target.label}
                                    </text>
                                    <text
                                        x={276}
                                        y={4}
                                        textAnchor="end"
                                        className="fill-zinc-400 text-[13px]"
                                        style={{ fontFamily: 'inherit' }}
                                    >
                                        {target.count}
                                    </text>
                                </g>
                            ))}
                        </g>
                    );
                })}
            </svg>
        </div>
    );
}
