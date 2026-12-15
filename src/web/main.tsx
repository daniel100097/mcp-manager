import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { Toaster } from "./components/ui/sonner";
import { TooltipProvider } from "./components/ui/tooltip";
import { queryClient, TRPCProvider, trpcClient } from "./lib/trpc";

// The theme follows the system setting; shadcn's dark styles hang off the `dark` class.
const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", prefersDark.matches);
applyTheme();
prefersDark.addEventListener("change", applyTheme);

createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <QueryClientProvider client={queryClient}>
            <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
                <TooltipProvider>
                    <BrowserRouter>
                        <App />
                    </BrowserRouter>
                    <Toaster position="bottom-center" />
                </TooltipProvider>
            </TRPCProvider>
        </QueryClientProvider>
    </StrictMode>,
);
