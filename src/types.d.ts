declare module "*.sql" {
    const text: string;
    export default text;
}

declare module "*.html" {
    const page: import("bun").HTMLBundle;
    export default page;
}
