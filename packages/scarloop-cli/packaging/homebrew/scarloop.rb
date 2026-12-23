# Homebrew formula for the scarloop CLI (P8). This file is the template: `node scripts/release.mjs` fills in the
# version and each platform's URL and SHA-256 and writes the result beside the release as scarloop.rb.
# Homebrew checks the SHA-256 before it installs. The sandbox runner ships inside the tarball and the launcher is
# pointed at it with SCARLOOP_SANDBOX_BIN, so every command the AI proposes still runs only through it.
class Scarloop < Formula
  desc "Scarloop harness CLI: every step decided by a rule, every change read back, signed audit"
  homepage "https://qvrone.com"
  version "@@VERSION@@"

  depends_on "node"

  on_macos do
    on_arm do
      url "@@URL:darwin-arm64@@"
      sha256 "@@SHA256:darwin-arm64@@"
    end
    on_intel do
      url "@@URL:darwin-x64@@"
      sha256 "@@SHA256:darwin-x64@@"
    end
  end

  on_linux do
    on_arm do
      url "@@URL:linux-arm64@@"
      sha256 "@@SHA256:linux-arm64@@"
    end
    on_intel do
      url "@@URL:linux-x64@@"
      sha256 "@@SHA256:linux-x64@@"
    end
  end

  def install
    libexec.install Dir["*"]
    (bin/"scarloop").write_env_script libexec/"bin/scarloop.mjs", SCARLOOP_SANDBOX_BIN: libexec/"bin/scarloop-sandbox"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/scarloop --version").strip
  end
end
