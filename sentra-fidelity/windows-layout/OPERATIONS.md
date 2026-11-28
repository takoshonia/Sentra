# Local operations and shutdown

The final local rerun was interrupted when the user quit Docker (container wait exited 125, unexpected EOF). Docker was not restarted. Final Windows/Linux Docker validation moved to GitHub Actions: https://github.com/takoshonia/Breakpoint/actions/runs/46178912890 .

After the thermal-restraint request, remaining local browser checks were sequential with Docker limited to one CPU and 3 GiB. Three independent URL runs passed the eight-surface identity preflight after the explicit worker initialization barrier. `pmset -g therm` reported no recorded thermal or performance warning; this is not a hardware-temperature measurement.

Stopped the confirmed development stacks with SIGTERM after checking their commands and working directories:

- Sentra fixture 5190, runner daemon 5182, API 5181, dashboard 5180 (the owned supervisor handled its children).
- Tbilisi traffic-deck Vite server 5288.

A subsequent listener check found these five ports closed. Docker Desktop backend and its Apple virtualization process were absent after the user's quit. No test server or test browser was left running on the host.

One unrelated editor preview remains: VS Code's embedded Live Server on port 5500. Native UI attempts could not stop it; the computer-use provider returned `noWindowsAvailable`. The editor extension host was not force-killed because it also hosts unrelated extensions and agent work. OS, IDE and assistant helper listeners were left intact. Docker and the stopped development stacks were not restarted.
