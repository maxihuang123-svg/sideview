import type { ViewMode } from "../../shared/types.js";
import type { RepoGraphSnapshot } from "../analyzer/index.js";

/**
 * Extensible VisualizationPlugin interface.
 * Future modes (e.g. API contracts, state machines, execution traces)
 * can implement this interface and register cleanly with the visualization registry.
 */
export interface VisualizationPlugin {
  readonly id: ViewMode;
  readonly label: string;
  readonly description: string;
  isAvailable(context: {
    snapshot: RepoGraphSnapshot;
    previewAvailable: boolean;
    dataAvailable: boolean;
    speedAvailable: boolean;
  }): boolean;
}

export const BUILTIN_PLUGINS: VisualizationPlugin[] = [
  {
    id: "blueprint",
    label: "Blueprint",
    description: "Focused plain-English flow of the feature being built",
    isAvailable: () => true,
  },
  {
    id: "preview",
    label: "Live",
    description: "Auto-following live preview of the running application",
    isAvailable: ({ previewAvailable }) => previewAvailable,
  },
  {
    id: "data",
    label: "Data",
    description: "Live database models, fields, and relationships",
    isAvailable: ({ dataAvailable }) => dataAvailable,
  },
  {
    id: "speed",
    label: "Speed",
    description: "Verified before-and-after performance comparisons",
    isAvailable: ({ speedAvailable }) => speedAvailable,
  },
];

export class VisualizationRegistry {
  private plugins = new Map<string, VisualizationPlugin>();

  constructor(initial: VisualizationPlugin[] = BUILTIN_PLUGINS) {
    for (const p of initial) {
      this.register(p);
    }
  }

  register(plugin: VisualizationPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  list(): VisualizationPlugin[] {
    return Array.from(this.plugins.values());
  }
}
