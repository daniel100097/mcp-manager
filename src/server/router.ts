import { activityRouter } from "./routers/activity";
import { assignmentsRouter } from "./routers/assignments";
import { authRouter } from "./routers/auth";
import { credentialsRouter } from "./routers/credentials";
import { customToolsRouter } from "./routers/custom-tools";
import { dashboardRouter } from "./routers/dashboard";
import { machinesRouter } from "./routers/machines";
import { mcpServersRouter } from "./routers/mcp-servers";
import { projectsRouter } from "./routers/projects";
import { settingsRouter } from "./routers/settings";
import { tokensRouter } from "./routers/tokens";
import { toolExecutionsRouter } from "./routers/tool-executions";
import { router } from "./trpc";

/** Every procedure the web UI calls. One sub-router per resource, in `routers/`. */
export const appRouter = router({
    auth: authRouter,
    settings: settingsRouter,
    dashboard: dashboardRouter,
    machines: machinesRouter,
    tokens: tokensRouter,
    projects: projectsRouter,
    assignments: assignmentsRouter,
    credentials: credentialsRouter,
    mcpServers: mcpServersRouter,
    customTools: customToolsRouter,
    activity: activityRouter,
    toolExecutions: toolExecutionsRouter,
});

export type AppRouter = typeof appRouter;
