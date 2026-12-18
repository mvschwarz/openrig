/** Modules supplied by the herdr-app JavaScript host. */
declare module "gpui-kit" {
  export interface ViewContext {
    notify(): void;
    spawn(task: (cx: ViewContext) => Promise<void>): void;
  }
  export class View {}
  export interface Element {
    id(value: string): this;
    size_full(): this;
    px(value: number): this;
    h(value: number): this;
    gap(value: number): this;
    flex(): this;
    flex_none(): this;
    flex_1(): this;
    items_center(): this;
    justify_center(): this;
    rounded(value: number): this;
    truncate(): this;
    max_w(value: number): this;
    font_medium(): this;
    text_size(value: number): this;
    text_color(value: string): this;
    bg(value: string): this;
    hover(style: (element: Element) => Element): this;
    border_b(value: number): this;
    border_color(value: string): this;
    on_click(handler: () => void): this;
    child(element: Element | string): this;
    children(elements: Element[]): this;
  }
  export function div(): Element;
}

declare module "gpui-base" {
  import type { Element } from "gpui-kit";
  export function h_flex(): Element;
  export function v_flex(): Element;
}

declare module "herdr" {
  export interface LayoutNode {
    id?: string;
    active?: string;
    children?: LayoutNode[];
    content?: { terminal?: string };
    header?: { content?: { props?: { revision?: string } } };
  }
  export function props<T>(): T | null;
  export function theme(): Record<
    "canvas" | "background" | "chrome" | "foreground" | "dim" | "muted" | "selected" | "hover" | "border", string
  >;
  export function run(command: "pane.focus", args: { terminal: string }): void;
  export function run(command: "layout.select", args: { stack?: string; child: string }): void;
  export function focused(): { terminal?: string } | null;
  export function layout(): LayoutNode | null;
  export function nextCommand(): Promise<string>;
  export function appHome(): string;
  export function readTextFile(path: string): Promise<string | null>;
  export function writeTextFile(path: string, content: string, expected: string | null): Promise<void>;
}
