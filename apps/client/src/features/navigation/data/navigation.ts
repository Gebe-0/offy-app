import type { ComponentType } from "react";
import {
  Home7Fill,
  Search3Fill,
  BookmarksFill,
  Settings4Fill,
} from "@mingcute/react";

export interface NavItem {
  id: string;
  labelKey: string;
  href?: string;
  Icon: ComponentType<{ size?: number; className?: string }>;
}

export const sidebarNavItems: NavItem[] = [
  { id: "home", labelKey: "common.sidebar.home", href: "/", Icon: Home7Fill },
  { id: "search", labelKey: "common.sidebar.search", Icon: Search3Fill },
  {
    id: "library",
    labelKey: "common.sidebar.library",
    href: "/library",
    Icon: BookmarksFill,
  },
  { id: "settings", labelKey: "common.sidebar.settings", Icon: Settings4Fill },
];
