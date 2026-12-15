import { useQuery } from "@tanstack/react-query";
import { Navigate, Route, Routes } from "react-router";
import { AppLayout } from "./layouts/AppLayout";
import { useTRPC } from "./lib/trpc";
import { ActivityIndex } from "./pages/activity/Index";
import { ActivityShow } from "./pages/activity/Show";
import { CredentialsIndex } from "./pages/credentials/Index";
import { CustomToolsEdit } from "./pages/custom-tools/Edit";
import { CustomToolsIndex } from "./pages/custom-tools/Index";
import { Dashboard } from "./pages/Dashboard";
import { Login } from "./pages/Login";
import { MachinesConnect } from "./pages/machines/Connect";
import { MachinesIndex } from "./pages/machines/Index";
import { MachinesShow } from "./pages/machines/Show";
import { McpServersCreate } from "./pages/mcp-servers/Create";
import { McpServersIndex } from "./pages/mcp-servers/Index";
import { McpServersShow } from "./pages/mcp-servers/Show";
import { NotFound } from "./pages/NotFound";
import { ProjectsIndex } from "./pages/projects/Index";
import { ProjectsShow } from "./pages/projects/Show";
import { SettingsProfile } from "./pages/settings/Profile";
import { TokensIndex } from "./pages/tokens/Index";

/** Routes of the signed-in app. URLs are the same as in the previous version of the app. */
function SignedInRoutes() {
    return (
        <AppLayout>
            <Routes>
                <Route path="/" element={<Dashboard />} />
                <Route path="/login" element={<Navigate to="/" replace />} />
                <Route path="/machines" element={<MachinesIndex />} />
                <Route path="/machines/:id" element={<MachinesShow />} />
                <Route path="/machines/:id/connect" element={<MachinesConnect />} />
                <Route path="/projects" element={<ProjectsIndex />} />
                <Route path="/projects/:id" element={<ProjectsShow />} />
                <Route path="/tokens" element={<TokensIndex />} />
                <Route path="/activity" element={<ActivityIndex />} />
                <Route path="/activity/:id" element={<ActivityShow />} />
                <Route path="/mcp-servers" element={<McpServersIndex />} />
                <Route path="/mcp-servers/create" element={<McpServersCreate />} />
                <Route path="/mcp-servers/:id" element={<McpServersShow />} />
                <Route path="/custom-tools" element={<CustomToolsIndex />} />
                <Route path="/custom-tools/create" element={<CustomToolsEdit />} />
                <Route path="/custom-tools/:id" element={<CustomToolsEdit />} />
                <Route path="/credentials" element={<CredentialsIndex />} />
                <Route path="/settings" element={<Navigate to="/settings/profile" replace />} />
                <Route path="/settings/profile" element={<SettingsProfile />} />
                <Route path="*" element={<NotFound />} />
            </Routes>
        </AppLayout>
    );
}

export function App() {
    const trpc = useTRPC();
    const session = useQuery(trpc.auth.session.queryOptions());

    if (session.isPending) return null;
    if (!session.data?.user) return <Login ssoProviders={session.data?.ssoProviders ?? []} />;
    return <SignedInRoutes />;
}
