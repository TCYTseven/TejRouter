/**
 * lib/routes: which target each request goes to. `learn` writes routes from a benchmark run,
 * `serve` follows them. Pure code, so the dashboard uses it in the browser too.
 */
export * from "./types";
export { formatTarget, parseTarget, RoutesError } from "./targets";
export { parseRoutes, routeFor, singleRoute } from "./routes-file";
export { kindOf, promptText } from "./text";
export { classify, trainClassifier } from "./classify";
export { LearnError, learnRoutes, type KindReport, type LearnOptions, type LearnReport, type LearnResult, type NamedTarget } from "./learn";
