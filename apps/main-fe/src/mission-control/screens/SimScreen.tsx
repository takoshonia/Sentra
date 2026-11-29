import type { ComponentType } from "react";
import { agentState } from "../sim";
import type { Agent, ScreenKind } from "../types";
import { ScrApi, ScrBoot, ScrPerf, ScrTerminal } from "./ConsoleScreens";
import type { ScreenProps } from "./screenTypes";
import { ScrChaos, ScrForm, ScrList, ScrMobile, ScrVisual } from "./StoreScreens";

const SCREENS: Record<ScreenKind, ComponentType<ScreenProps>> = {
  form: ScrForm,
  chaos: ScrChaos,
  list: ScrList,
  terminal: ScrTerminal,
  verify: ScrTerminal,
  mobile: ScrMobile,
  visual: ScrVisual,
  perf: ScrPerf,
  api: ScrApi,
};

export interface SimScreenProps {
  agent: Agent;
  /** Demo-seconds. */
  time: number;
}

/** What the virtual computer shows at `time`. */
export function SimScreen({ agent, time }: SimScreenProps) {
  const state = agentState(agent, time);
  const Screen = SCREENS[agent.kind];
  const isPhone = agent.platform.window === "phone";
  // The em grows with the viewport width (cqw = 1% of the window viewport): larger in small tiles, calmer in big windows.
  const sizeClass = isPhone ? "text-[length:7cqw]" : "text-[length:calc(5.5px_+_1.1cqw)]";
  if (agent.screenshotUrl) {
    return <img src={agent.screenshotUrl} alt="" className="absolute inset-0 size-full bg-white object-contain" />;
  }
  return <div className={`absolute inset-0 ${sizeClass}`}>{state.status === "queued" ? <ScrBoot agent={agent} time={time} /> : <Screen agent={agent} state={state} />}</div>;
}
