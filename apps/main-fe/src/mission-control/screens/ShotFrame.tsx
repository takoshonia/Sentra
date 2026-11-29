import { AnimatePresence, motion } from "motion/react";
import { useElementSize } from "../stage/useElementSize";
import type { AgentKey } from "../types";
import { AgentCursor } from "./AgentCursor";
import type { CssVars } from "./cssVars";

export interface ShotViewport {
  width: number;
  height: number;
}

export interface ShotPoint {
  x: number;
  y: number;
}

export interface ShotBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FittedSize {
  width: number;
  height: number;
}

interface FitParams {
  container: ShotViewport;
  viewport: ShotViewport;
}

/** The largest box with the screenshot's aspect ratio that fits the container. */
function fitWithin({ container, viewport }: FitParams): FittedSize {
  if (container.width <= 0 || container.height <= 0) return { width: 0, height: 0 };
  const scale = Math.min(container.width / viewport.width, container.height / viewport.height);
  return { width: viewport.width * scale, height: viewport.height * scale };
}

export interface ShotFrameProps {
  url: string;
  /** Viewport the step captured, in CSS pixels; drives the framing. */
  viewport: ShotViewport;
  /** Full-page capture of the same step, when the runner recorded one. */
  fullPageUrl?: string | null;
  /** Scroll the full-page capture instead of fitting the viewport shot. Only the focused tile does. */
  allowFullPage?: boolean;
  clickPoint?: ShotPoint | null;
  stepLabel?: string | null;
  clicking?: boolean;
  agent: AgentKey;
  /** Element a layout check measured, outlined over the image when present. */
  box?: ShotBox | null;
  /** Changes per step so the label animates again for a repeated instruction. */
  stepKey?: string | number;
}

/**
 * A step's screenshot fitted whole inside the window (`object-contain`, never cropped). The fitted box keeps
 * the screenshot's own aspect ratio, so the agent's pointer and a layout box can be placed by percentage.
 */
export function ShotFrame({
  url,
  viewport,
  fullPageUrl = null,
  allowFullPage = false,
  clickPoint = null,
  stepLabel = null,
  clicking = false,
  agent,
  box = null,
  stepKey,
}: ShotFrameProps) {
  const { ref, size } = useElementSize<HTMLDivElement>();
  const showFullPage = allowFullPage && fullPageUrl !== null;
  const fitted = fitWithin({ container: size, viewport });
  const pointStyle: CssVars | null =
    clickPoint === null
      ? null
      : {
          left: `${Math.min(100, Math.max(0, (clickPoint.x / viewport.width) * 100))}%`,
          top: `${Math.min(100, Math.max(0, (clickPoint.y / viewport.height) * 100))}%`,
        };
  const boxStyle: CssVars | null =
    box === null
      ? null
      : {
          left: `${(box.x / viewport.width) * 100}%`,
          top: `${(box.y / viewport.height) * 100}%`,
          width: `${(box.width / viewport.width) * 100}%`,
          height: `${(box.height / viewport.height) * 100}%`,
        };

  return (
    <div ref={ref} className="absolute inset-0 overflow-hidden bg-app-white">
      {showFullPage ? (
        <div className="h-full overflow-y-auto">
          <img src={fullPageUrl} alt="" className="block h-auto w-full" />
        </div>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          {fitted.width > 0 ? (
            <div className="relative" style={{ width: fitted.width, height: fitted.height }}>
              <img src={url} alt="" className="block size-full object-contain" />
              {boxStyle === null ? null : <span className="pointer-events-none absolute border-2 border-danger" style={boxStyle} />}
              {pointStyle === null ? null : (
                <AgentCursor x={pointStyle.left} y={pointStyle.top} agent={agent} clicking={clicking} />
              )}
            </div>
          ) : null}
        </div>
      )}
      <AnimatePresence>
        {stepLabel ? (
          <motion.span
            key={`${stepKey ?? ""}-${stepLabel}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4, transition: { duration: 0.2 } }}
            transition={{ duration: 1.5, ease: "easeOut" }}
            className="pointer-events-none absolute bottom-2 left-2 max-w-[calc(100%-16px)] truncate rounded-sm bg-console-black/80 px-2 py-1 font-mono text-2xs leading-none text-app-white shadow-md"
          >
            {stepLabel}
          </motion.span>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
