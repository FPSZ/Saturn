FROM ubuntu:24.04

ARG APT_MIRROR=""
ARG PYPI_INDEX_URL=""
ARG NODE_VERSION=22.14.0
ARG UV_VERSION=0.6.12
ARG YQ_VERSION=v4.45.1
ARG SANDBOX_UID=1000
ARG SANDBOX_GID=1000

ENV DEBIAN_FRONTEND=noninteractive \
    LC_ALL=C.UTF-8 \
    LANG=C.UTF-8 \
    UV_CACHE_DIR=/tmp/uv-cache \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true; \
    fi && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      dnsutils \
      fd-find \
      file \
      git \
      iproute2 \
      jq \
      netcat-openbsd \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      socat \
      tmux \
      unzip \
      wget \
      xz-utils && \
    rm -rf /var/lib/apt/lists/* && \
    ln -sf /usr/bin/fdfind /usr/local/bin/fd

RUN ARCH="$(dpkg --print-architecture)" && \
    case "${ARCH}" in \
      amd64) NODE_ARCH="x64"; YQ_ARCH="amd64"; UV_ARCH="x86_64-unknown-linux-gnu" ;; \
      arm64) NODE_ARCH="arm64"; YQ_ARCH="arm64"; UV_ARCH="aarch64-unknown-linux-gnu" ;; \
      *) echo "Unsupported architecture: ${ARCH}" && exit 1 ;; \
    esac && \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o /tmp/node.tar.xz && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && \
    rm -f /tmp/node.tar.xz && \
    curl -fsSL "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${YQ_ARCH}" -o /usr/local/bin/yq && \
    chmod 0755 /usr/local/bin/yq && \
    curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${UV_ARCH}.tar.gz" -o /tmp/uv.tar.gz && \
    tar -xzf /tmp/uv.tar.gz -C /tmp && \
    install -m 0755 "/tmp/uv-${UV_ARCH}/uv" /usr/local/bin/uv && \
    install -m 0755 "/tmp/uv-${UV_ARCH}/uvx" /usr/local/bin/uvx && \
    rm -rf /tmp/uv.tar.gz "/tmp/uv-${UV_ARCH}"

RUN if ! getent group "${SANDBOX_GID}" >/dev/null; then groupadd -g "${SANDBOX_GID}" saturn; fi && \
    if ! id -u saturn >/dev/null 2>&1; then \
      EXISTING_USER="$(getent passwd "${SANDBOX_UID}" | cut -d: -f1 || true)"; \
      if [ -n "${EXISTING_USER}" ]; then usermod -l saturn -d /home/saturn -m "${EXISTING_USER}"; \
      else useradd -m -u "${SANDBOX_UID}" -g "${SANDBOX_GID}" -s /bin/bash saturn; fi; \
    fi && \
    mkdir -p /workspace /readonly && \
    chown -R "${SANDBOX_UID}:${SANDBOX_GID}" /workspace /home/saturn

COPY saturn-sandbox-probe /usr/local/bin/saturn-sandbox-probe
RUN chmod 0755 /usr/local/bin/saturn-sandbox-probe

ARG PWNDBG_VERSION=2026.10.28
ARG RADARE2_VERSION=5.9.8
ARG FFUF_VERSION=2.1.0
ARG HTTPX_VERSION=1.6.10
ARG NUCLEI_VERSION=3.3.9
ARG PWNTOOLS_VERSION=4.14.1
ARG ROPGADGET_VERSION=7.6
ARG ROPPER_VERSION=1.13.10
ARG Z3_VERSION=4.14.1.0
ARG PYCRYPTODOME_VERSION=3.21.0
ARG SEMGREP_VERSION=1.109.0
ARG SQLMAP_VERSION=1.9.2
ARG ONE_GADGET_VERSION=1.10.0
ARG SECCOMP_TOOLS_VERSION=1.6.2
ARG HTTPX_PY_VERSION=0.28.1
ARG PYYAML_VERSION=6.0.2

USER root

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true; \
    fi && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      binutils \
      build-essential \
      checksec \
      gcc \
      g++ \
      gdb \
      gdb-multiarch \
      ltrace \
      nmap \
      openssl \
      patchelf \
      libgmp-dev \
      libmpfr-dev \
      libmpc-dev \
      python3-dev \
      qemu-user \
      ruby \
      ruby-dev \
      strace && \
    rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/saturn-sec-venv && \
    /opt/saturn-sec-venv/bin/pip install --no-cache-dir \
      ${PYPI_INDEX_URL:+--index-url "${PYPI_INDEX_URL}"} \
      "pwntools==${PWNTOOLS_VERSION}" \
      "ROPgadget==${ROPGADGET_VERSION}" \
      "ropper==${ROPPER_VERSION}" \
      "z3-solver==${Z3_VERSION}" \
      "pycryptodome==${PYCRYPTODOME_VERSION}" \
      "semgrep==${SEMGREP_VERSION}" \
      "sqlmap==${SQLMAP_VERSION}" \
      sympy \
      gmpy2 \
      numpy \
      pillow \
      scipy \
      requests \
      "httpx==${HTTPX_PY_VERSION}" \
      "pyyaml==${PYYAML_VERSION}" \
      beautifulsoup4 \
      lxml && \
    mkdir -p /opt/saturn-pyuser/bin && chmod -R 1777 /opt/saturn-pyuser && \
    PY_SITE="$(/opt/saturn-sec-venv/bin/python3 -c 'import site; print(site.getsitepackages()[0])')" && \
    echo "/opt/saturn-pyuser" > "${PY_SITE}/saturn-pyuser.pth" && \
    ln -sf /opt/saturn-sec-venv/bin/ROPgadget /usr/local/bin/ROPgadget && \
    ln -sf /opt/saturn-sec-venv/bin/ropper /usr/local/bin/ropper && \
    ln -sf /opt/saturn-sec-venv/bin/semgrep /usr/local/bin/semgrep && \
    ln -sf /opt/saturn-sec-venv/bin/sqlmap /usr/local/bin/sqlmap && \
    ln -sf /opt/saturn-sec-venv/bin/pwn /usr/local/bin/pwn

RUN gem install --no-document \
      "one_gadget:${ONE_GADGET_VERSION}" \
      "seccomp-tools:${SECCOMP_TOOLS_VERSION}"

RUN ARCH="$(dpkg --print-architecture)" && \
    curl -fsSL "https://github.com/pwndbg/pwndbg/releases/download/${PWNDBG_VERSION}/pwndbg_${PWNDBG_VERSION}_${ARCH}.deb" -o /tmp/pwndbg.deb && \
    apt-get update && \
    apt-get install -y --no-install-recommends /tmp/pwndbg.deb && \
    rm -f /tmp/pwndbg.deb && \
    rm -rf /var/lib/apt/lists/*

RUN ARCH="$(dpkg --print-architecture)" && \
    case "${ARCH}" in \
      amd64) GO_ARCH="amd64" ;; \
      arm64) GO_ARCH="arm64" ;; \
      *) echo "Unsupported architecture: ${ARCH}" && exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/radareorg/radare2/releases/download/${RADARE2_VERSION}/radare2_${RADARE2_VERSION}_${ARCH}.deb" -o /tmp/radare2.deb && \
    apt-get update && \
    apt-get install -y --no-install-recommends /tmp/radare2.deb && \
    rm -f /tmp/radare2.deb && rm -rf /var/lib/apt/lists/* && \
    curl -fsSL "https://github.com/ffuf/ffuf/releases/download/v${FFUF_VERSION}/ffuf_${FFUF_VERSION}_linux_${GO_ARCH}.tar.gz" -o /tmp/ffuf.tar.gz && \
    tar -xzf /tmp/ffuf.tar.gz -C /usr/local/bin ffuf && \
    chmod 0755 /usr/local/bin/ffuf && rm -f /tmp/ffuf.tar.gz && \
    curl -fsSL "https://github.com/projectdiscovery/httpx/releases/download/v${HTTPX_VERSION}/httpx_${HTTPX_VERSION}_linux_${GO_ARCH}.zip" -o /tmp/httpx.zip && \
    unzip -q -o /tmp/httpx.zip httpx -d /usr/local/bin && \
    chmod 0755 /usr/local/bin/httpx && rm -f /tmp/httpx.zip && \
    curl -fsSL "https://github.com/projectdiscovery/nuclei/releases/download/v${NUCLEI_VERSION}/nuclei_${NUCLEI_VERSION}_linux_${GO_ARCH}.zip" -o /tmp/nuclei.zip && \
    unzip -q -o /tmp/nuclei.zip nuclei -d /usr/local/bin && \
    chmod 0755 /usr/local/bin/nuclei && rm -f /tmp/nuclei.zip

ENV PIP_TARGET="/opt/saturn-pyuser" \
    PIP_DISABLE_PIP_VERSION_CHECK="1" \
    PATH="/opt/saturn-pyuser/bin:/opt/saturn-sec-venv/bin:${PATH}"

USER root

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true; \
    fi && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      bc \
      bison \
      clang \
      cmake \
      cpio \
      dwarves \
      flex \
      gzip \
      kmod \
      libelf-dev \
      libssl-dev \
      lld \
      llvm \
      musl-tools \
      ninja-build \
      pkg-config \
      qemu-system-arm \
      qemu-system-x86 \
      rsync \
      xz-utils && \
    rm -rf /var/lib/apt/lists/*

ARG DOCKER_CE_VERSION=5:28.0.1-1~ubuntu.24.04~noble
ARG DOCKER_BUILDX_VERSION=0.21.1-1~ubuntu.24.04~noble
ARG DOCKER_COMPOSE_VERSION=2.33.1-1~ubuntu.24.04~noble

USER root

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true; \
    fi && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      binutils \
      build-essential \
      default-mysql-client \
      diffutils \
      gdb \
      gnupg \
      iproute2 \
      lsof \
      patch \
      postgresql-client \
      sqlite3 \
      strace && \
    install -m 0755 -d /etc/apt/keyrings && \
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc && \
    chmod a+r /etc/apt/keyrings/docker.asc && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      "docker-ce=${DOCKER_CE_VERSION}" \
      "docker-ce-cli=${DOCKER_CE_VERSION}" \
      containerd.io \
      "docker-buildx-plugin=${DOCKER_BUILDX_VERSION}" \
      "docker-compose-plugin=${DOCKER_COMPOSE_VERSION}" && \
    rm -rf /var/lib/apt/lists/* && \
    usermod -aG docker saturn

WORKDIR /workspace
USER saturn
