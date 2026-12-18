# Runtime contents and source

This AppImage includes the zproxy NativeAOT program, Bun, the pinned Oh My Pi
source, its production JavaScript dependencies, its Linux x86-64 native addon,
the in-process agy-fix runtime patch, and the non-glibc shared libraries used
by these components. OMP support remains optional: pass `--omp` to use it.
No upstream account or credential is included.

The build records source revisions, download hashes, the npm lock hash, library
package versions, and the required glibc version in
`usr/share/zproxy/bundle.json`. The same manifest is published beside the image.
The bundled OMP package sources are in `usr/lib/zproxy/omp/vendor/omp`; the checked zproxy
patch is `usr/lib/zproxy/omp/patch-upstream.mjs`. JavaScript package licenses and
native third-party notices remain in their original package directories.
The routing engine and host bridge in `usr/lib/zproxy/omp/router` and
`usr/lib/zproxy/omp/shim` are maintained in this repository. They began as a
snapshot of the MIT-licensed `omp-shims` project and have been reorganised and
edited here; the provenance and license terms are recorded in
`usr/lib/zproxy/omp/NOTICE-shims.md`.

OMP source: https://github.com/can1357/oh-my-pi

Gemini Web protocol library source (pristine snapshot linked into the slim `zproxy-gemini-web` static Go worker): https://github.com/Mag1cFall/Gemini-Web2API

Gemini Remote Robin protocol library source (pristine snapshot linked into the slim `zproxy-gemini-remote` static Go worker): https://github.com/KyongSik-Yoon/gemini-desktop-linux

routing layer provenance (omp-shims snapshot, reorganized here): https://github.com/PamelaSprin47685ghall/omp-shims

Bun source and JavaScriptCore notices: https://github.com/oven-sh/bun

.NET source: https://github.com/dotnet/runtime

AppImage runtime source: https://github.com/AppImage/type2-runtime

The `dotnet`, `system`, Bun, OMP, and AppImage license files are included in this
directory. The distribution package and source package versions for each copied
system library are in the manifest. Their corresponding sources are available
from the Ubuntu package archive at https://archive.ubuntu.com/ubuntu/pool/ for
the official CI build. The build does not copy a host .NET SDK, npm cache,
credential store, or user configuration into the image.

The host provides the Linux kernel, glibc, standard system configuration and CA
trust roots. The minimum glibc version is measured from the bundled ELF files;
it is not a claim of compatibility with every Linux distribution. Optional OMP
CLI features that invoke outside programs still require those programs.
