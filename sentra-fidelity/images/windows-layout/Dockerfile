FROM --platform=linux/amd64 node:24-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN sed -i 's/Components: main/Components: main contrib/g' /etc/apt/sources.list.d/debian.sources && apt-get update && apt-get install -y --no-install-recommends python3 python3-venv fontconfig unzip cabextract ca-certificates wget curl && python3 -m venv /opt/font-tools
ENV PATH=/opt/font-tools/bin:$PATH
WORKDIR /work
COPY tools/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt
# Exact Chrome package and checksum from the existing experiment, not "latest".
RUN curl --fail --location --retry 2 https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_158.0.8127.88-1_amd64.deb -o /tmp/chrome.deb && echo 'a656b2db00a8cb7f13a1d754f6aad91f84014906452c6dfb7f3ead93035da03b  /tmp/chrome.deb' | sha256sum -c - && apt-get install -y /tmp/chrome.deb && rm /tmp/chrome.deb
COPY analysis/font-and-capture-experiments/build-tools/wget-curl /tmp/wget-curl
RUN mv /usr/bin/wget /usr/bin/wget.original && install -m755 /tmp/wget-curl /usr/bin/wget && echo 'ttf-mscorefonts-installer msttcorefonts/accepted-mscorefonts-eula select true' | debconf-set-selections && echo 'ttf-mscorefonts-installer msttcorefonts/dlurl string https://phoenixnap.dl.sourceforge.net/project/corefonts/the%20fonts/final/' | debconf-set-selections && apt-get install -y --no-install-recommends ttf-mscorefonts-installer=3.8.1 && mv /usr/bin/wget.original /usr/bin/wget && rm -rf /var/lib/apt/lists/*
COPY tools /work/tools
COPY analysis/font-and-capture-experiments/vendor/Selawik_Release.zip /tmp/selawik.zip
RUN unzip -q /tmp/selawik.zip -d /tmp/selawik && mkdir -p /usr/local/share/fonts/sentra-layout && python tools/patch-metrics.py /tmp/selawik/selawk.ttf /usr/local/share/fonts/sentra-layout/sentra-layout.ttf --family 'Sentra Layout Sans' && rm -rf /tmp/selawik*
COPY analysis/font-and-capture-experiments/vendor/Selawik-LICENSE.txt /usr/share/doc/sentra-layout/OFL.txt
COPY images/windows-layout/fonts.conf /etc/fonts/conf.d/00-sentra-windows-layout.conf
RUN fc-cache -f && dpkg-query -W > /opt/dpkg-manifest.txt && fc-list --format '%{family}\n' > /opt/font-families.txt
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN python3 tools/prepare-probes.py
ENV CHROME_PATH=/usr/bin/google-chrome SENTRA_IMAGE_ID=windows-layout-docker
ENTRYPOINT ["node", "--import", "tsx", "src/windows-layout-cli.ts"]
