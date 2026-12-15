import { json } from "../request";

export const notFound = () => json({ error: "Not found." }, { status: 404 });
export const unprocessable = (message: string) => json({ error: message }, { status: 422 });

/** The JSON body of a request, or the response that refuses a missing or malformed one. */
export async function readJson(request: Request, what: string): Promise<unknown | Response> {
    const body = await request.text();
    if (!body) return json({ error: "A JSON body is required." }, { status: 400 });
    try {
        return JSON.parse(body);
    } catch (error) {
        return unprocessable(`Invalid ${what}: ${error instanceof Error ? error.message : "not JSON"}`);
    }
}
