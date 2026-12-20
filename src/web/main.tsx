import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { routes } from "./App";
import { Toaster } from "./components/ui/sonner";
import { queryClient, TRPCProvider, trpcClient } from "./lib/trpc";

const router = createBrowserRouter(routes);

createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <QueryClientProvider client={queryClient}>
            <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
                <RouterProvider router={router} />
                <Toaster position="bottom-center" />
            </TRPCProvider>
        </QueryClientProvider>
    </StrictMode>,
);
