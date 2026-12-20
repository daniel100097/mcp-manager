import { db, type Machine, machines, type Project, projects, type User, userIdentities, users } from "../src/server/db";
import { slugifyMachine } from "../src/server/domain/slugs";
import { appRouter } from "../src/server/router";

let sequence = 0;
const next = () => ++sequence;

export async function createUser(overrides: Partial<typeof users.$inferInsert> & { passwordHash?: string | null } = {}): Promise<User> {
    const n = next();
    const { passwordHash, ...fields } = overrides;
    const user = db
        .insert(users)
        .values({
            name: `User ${n}`,
            email: `user${n}@example.com`,
            emailVerifiedAt: new Date(),
            ...fields,
        })
        .returning()
        .get();
    if (passwordHash !== null)
        db.insert(userIdentities)
            .values({
                userId: user.id,
                provider: "credential",
                providerSubject: String(user.id),
                password: passwordHash ?? (await Bun.password.hash("password", { algorithm: "bcrypt", cost: 4 })),
            })
            .run();
    return user;
}

export function createMachine(user: User, overrides: Partial<typeof machines.$inferInsert> = {}): Machine {
    const name = overrides.name ?? `Machine ${next()}`;
    return db
        .insert(machines)
        .values({ userId: user.id, name, slug: slugifyMachine(name), ...overrides })
        .returning()
        .get();
}

export function createProject(machine: Machine, overrides: Partial<typeof projects.$inferInsert> = {}): Project {
    const n = next();
    return db
        .insert(projects)
        .values({ userId: machine.userId, machineId: machine.id, projectKey: `project-${n}`, name: `Project ${n}`, ...overrides })
        .returning()
        .get();
}

/** Calls tRPC procedures as `user` (or as a visitor), the way the web UI does. */
export function caller(user: User | null = null) {
    return callerWithHeaders(user).api;
}

/** Like `caller`, and also gives the headers a call adds to the HTTP response, such as `Set-Cookie`. */
export function callerWithHeaders(user: User | null = null, cookie?: string, clientIp = "127.0.0.1") {
    const responseHeaders = new Headers();
    const api = appRouter.createCaller({
        request: new Request("http://localhost:8000/trpc", { headers: cookie ? { cookie: cookie.split(";")[0]! } : {} }),
        responseHeaders,
        user,
        clientIp,
    });
    return { api, responseHeaders };
}
