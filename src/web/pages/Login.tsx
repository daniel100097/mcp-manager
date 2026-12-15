import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BrandMark } from "@/layouts/AppLayout";
import { fieldErrors, useTRPC } from "@/lib/trpc";

export function Login({ ssoProviders }: { ssoProviders: { id: string; label: string }[] }) {
    const trpc = useTRPC();
    const queryClient = useQueryClient();
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const login = useMutation(trpc.auth.login.mutationOptions({ onSuccess: () => queryClient.invalidateQueries() }));
    const errors = fieldErrors(login.error);
    // Single sign-on comes back to this page with what happened, e.g. that registration is closed.
    const status = new URLSearchParams(window.location.search).get("status");

    const submit = (event: FormEvent) => {
        event.preventDefault();
        login.mutate({ email, password });
    };

    return (
        <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
            <Card className="w-full max-w-sm">
                <CardHeader>
                    <BrandMark />
                    <CardTitle className="mt-3 text-xl">Sign in to mcp-manager</CardTitle>
                    <CardDescription>One MCP endpoint for all your coding agents.</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    {status && (
                        <p role="status" className="rounded-lg bg-muted px-3 py-2 text-sm">
                            {status}
                        </p>
                    )}
                    {ssoProviders.map((provider) => (
                        <Button key={provider.id} variant="outline" asChild>
                            <a href={`/auth/${provider.id}/redirect`}>Continue with {provider.label}</a>
                        </Button>
                    ))}
                    <form onSubmit={submit} className="flex flex-col gap-3">
                        <div className="grid gap-1.5">
                            <Label htmlFor="email">Email</Label>
                            <Input
                                id="email"
                                type="email"
                                autoComplete="username"
                                value={email}
                                onChange={(event) => setEmail(event.target.value)}
                                required
                            />
                        </div>
                        <div className="grid gap-1.5">
                            <Label htmlFor="password">Password</Label>
                            <Input
                                id="password"
                                type="password"
                                autoComplete="current-password"
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                                required
                            />
                        </div>
                        {(errors.email ?? errors.password) && (
                            <p role="alert" className="text-sm text-destructive">
                                {errors.email ?? errors.password}
                            </p>
                        )}
                        <Button type="submit" disabled={login.isPending}>
                            {login.isPending ? "Signing in…" : "Sign in"}
                        </Button>
                    </form>
                </CardContent>
            </Card>
        </main>
    );
}
