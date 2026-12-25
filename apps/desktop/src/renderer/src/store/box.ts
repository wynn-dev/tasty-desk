import { useSyncExternalStore } from 'react'

/** Minimal observable value for app-wide state. */
export class Box<T> {
  private ls = new Set<() => void>()
  constructor(private v: T) {}
  get = () => this.v
  set(v: T) {
    this.v = v
    for (const l of this.ls) l()
  }
  subscribe = (l: () => void) => {
    this.ls.add(l)
    return () => this.ls.delete(l)
  }
  use(): T {
    return useSyncExternalStore(this.subscribe, this.get, this.get)
  }
}
