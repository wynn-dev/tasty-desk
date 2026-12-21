// deno-lint-ignore-file
/* eslint-disable */
// biome-ignore: needed import
import type { OneRouter } from 'one'

declare module 'one' {
  export namespace OneRouter {
    export interface __routes<T extends string = string> extends Record<string, unknown> {
      StaticRoutes: `/`
      DynamicRoutes:
        | `/desk/${OneRouter.SingleRoutePart<T>}`
        | `/panel/${OneRouter.SingleRoutePart<T>}`
      DynamicRouteTemplate:
        | `/desk/[desk]`
        | `/panel/[desk]`
      IsTyped: true
      RouteTypes: {
        "/desk/[desk]": RouteInfo<{ "desk": string }, "/desk/[desk]">
        "/panel/[desk]": RouteInfo<{ "desk": string }, "/panel/[desk]">
      }
    }
  }
}

type RouteInfo<Params extends object, Path extends string> = {
  Params: Params
  LoaderProps: import('one').LoaderProps<Params, OneRouter.LoaderSearchParams<Path>>
}