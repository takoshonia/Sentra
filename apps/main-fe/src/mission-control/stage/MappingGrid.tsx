import { Icon } from "../../components/ui/Icon";
import type { MappingTileView } from "../stream/runState";

export interface MappingGridProps {
  tiles: MappingTileView[];
}

/**
 * Pages the map crawl has loaded so far, one tile each, with the crawl's own screenshot.
 * Scrolls when there are more tiles than fit; the count above it covers everything found.
 */
export function MappingGrid({ tiles }: MappingGridProps) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
        {tiles.map((tile) => (
          <li key={tile.id} className="min-w-0 overflow-hidden rounded-lg bg-panel shadow-tile-ring">
            <div className="aspect-video overflow-hidden bg-screen">
              {tile.screenshotUrl ? (
                <img
                  src={tile.screenshotUrl}
                  alt={`Screenshot of ${tile.path}`}
                  loading="lazy"
                  className="h-full w-full object-contain"
                />
              ) : (
                <span className="flex h-full items-center justify-center text-tertiary">
                  <Icon name="image" size={16} />
                </span>
              )}
            </div>
            <p className="flex items-center gap-1.5 px-2 py-1.5">
              <Icon name="globe" size={10} className="flex-none text-tertiary" />
              <span className="truncate font-mono text-2xs text-secondary" title={tile.url}>
                {tile.path}
              </span>
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
