"""Check and package the Chrome extension for a Web Store submission."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import struct
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parent.parent
RUNTIME = {
    "manifest.json", "popup.html", "job.html", "style.css",
    "automatic.js", "background.js", "buffered.js", "dash.js", "detect.js", "hls.js",
    "i18n.js", "job.js", "media-groups.js", "media.js", "mse-buffer.js", "mse.js", "mux.js", "popup.js",
    "segments.js", "sniff.js", "stream-network.js", "vendor/mediabunny.min.mjs", "vendor/mediabunny-LICENSE.txt",
    "vendor/mediabunny-NOTICE.txt",
}


def read_file(name):
    source = ROOT / name
    if source.resolve() != source or not source.is_file():
        raise ValueError(f"Expected a regular file in the extension: {name}")
    return source.read_bytes()


def localized_value(value, messages):
    if value.startswith("__MSG_") and value.endswith("__"):
        return messages.get(value[6:-2], {}).get("message", "")
    return value


def extension_files():
    manifest = json.loads(read_file("manifest.json"))
    if manifest["manifest_version"] != 3:
        raise ValueError("The store package requires a Manifest V3 extension.")

    locale_files = sorted((ROOT / "_locales").glob("*/messages.json"))
    locales = {
        path.parent.name: json.loads(read_file(path.relative_to(ROOT).as_posix()))
        for path in locale_files
    }
    default = manifest["default_locale"]
    if default not in locales:
        raise ValueError(f"Missing the default locale: {default}")
    for locale, messages in locales.items():
        missing = locales[default].keys() - messages.keys()
        if missing:
            raise ValueError(f"{locale} is missing messages: {', '.join(sorted(missing))}")
        for key, limit in (("name", 75), ("description", 132)):
            localized = localized_value(manifest[key], messages)
            if not localized.strip() or len(localized) > limit:
                raise ValueError(f"{locale} has an empty or oversized manifest {key} ({limit} characters max).")
        title = localized_value(manifest["action"]["default_title"], messages)
        if not title.strip():
            raise ValueError(f"{locale} is missing the extension action title.")

    action = manifest["action"]
    entry_points = {manifest["background"]["service_worker"], action["default_popup"]}
    for content in manifest["content_scripts"]:
        entry_points.update(content.get("js", []))
        entry_points.update(content.get("css", []))
    if entry_points - RUNTIME:
        raise ValueError(f"Review new runtime entry points: {', '.join(sorted(entry_points - RUNTIME))}")

    icons = manifest["icons"]
    if "128" not in icons:
        raise ValueError("A 128×128 extension icon is required.")
    icon_files = set()
    for group in (icons, action["default_icon"]):
        for size, name in group.items():
            data = read_file(name)
            if not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) < 24:
                raise ValueError(f"Expected a PNG icon: {name}")
            if struct.unpack_from(">II", data, 16) != (int(size), int(size)):
                raise ValueError(f"Expected a {size}×{size} icon: {name}")
            icon_files.add(name)

    names = RUNTIME | icon_files | {p.relative_to(ROOT).as_posix() for p in locale_files}
    return {name: read_file(name) for name in sorted(names)}, len(locales)


def write_package(files, output):
    archive_data = BytesIO()
    with ZipFile(archive_data, "w") as archive:
        for name, data in files.items():
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(archive_data) as archive:
        if archive.namelist() != list(files) or archive.testzip() is not None:
            raise ValueError("The ZIP did not pass package verification.")
    data = archive_data.getvalue()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as destination:
        destination.write(data)
    print(f"{output} ({len(data):,} bytes, SHA-256 {sha256(data).hexdigest()})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write a new ZIP after checking the extension.")
    args = parser.parse_args()
    try:
        files, locales = extension_files()
        print(f"Verified {len(files)} extension files and {locales} locales.")
        if args.output:
            write_package(files, args.output)
    except (KeyError, OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
