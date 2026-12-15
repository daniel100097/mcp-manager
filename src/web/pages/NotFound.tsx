import { Link } from "react-router";

export function NotFound() {
    return (
        <div className="py-24 text-center">
            <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
            <p className="mt-2 text-sm text-muted-foreground">
                It may have been deleted, or the link is wrong.{" "}
                <Link to="/" className="font-medium text-foreground underline">
                    Back to Home
                </Link>
            </p>
        </div>
    );
}
