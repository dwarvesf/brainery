#!/usr/bin/env bash
# Media budget gate for the vault. Compresses one file IN PLACE when it beats
# the original by >=10%; otherwise leaves it untouched. Extension never changes,
# so links keep working. Used by .github/workflows/media-sync.yml before every
# R2 upload; authors can run it locally too: _meta/scripts/compress-media.sh <file>
#
# Budget: stills capped at 1600px on the long edge (png/jpg quantized or
# re-encoded, webp q80), gif lossy-optimized (scaled 0.8 when still over 3MB),
# video 1280px h264 crf30. Talk slides (assets/<slug>/slides/slide-*) are the
# exception: they keep a 3200px edge and a 500 KB target, since a slide shown
# wider than 800 CSS px blurs on a 2x screen at 1600. Needs: imagemagick or sips, pngquant, gifsicle,
# ffmpeg, webp tools. Missing tool = that type passes through untouched.
set -uo pipefail
f="${1:-}"
[ -f "$f" ] || exit 0
ext="${f##*.}"
case "$ext" in *[A-Z]*) ext=$(printf '%s' "$ext" | tr '[:upper:]' '[:lower:]');; esac
osz=$(stat -f%z "$f" 2>/dev/null || stat -c%s "$f")
edge=1600; target=204800
case "$f" in assets/*/slides/slide-*|*/assets/*/slides/slide-*) edge=3200; target=512000;; esac

read_image_dims() { # sets img_w and img_h; returns 1 when header cannot be read
  img_w=0; img_h=0
  case "$ext" in
    png|webp)
      local raw
      raw=$(od -An -v -tu1 -N 30 -- "$f" 2>/dev/null) || return 1
      # shellcheck disable=SC2086
      set -- $raw
      if [ "$ext" = png ]; then
        [ "$#" -ge 24 ] || return 1
        [ "$1" -eq 137 ] && [ "$2" -eq 80 ] && [ "$3" -eq 78 ] && [ "$4" -eq 71 ] \
          && [ "$5" -eq 13 ] && [ "$6" -eq 10 ] && [ "$7" -eq 26 ] && [ "$8" -eq 10 ] \
          && [ "${13}" -eq 73 ] && [ "${14}" -eq 72 ] && [ "${15}" -eq 68 ] && [ "${16}" -eq 82 ] || return 1
        img_w=$(( (${17} << 24) | (${18} << 16) | (${19} << 8) | ${20} ))
        img_h=$(( (${21} << 24) | (${22} << 16) | (${23} << 8) | ${24} ))
      else
        [ "$#" -ge 25 ] || return 1
        [ "$1" -eq 82 ] && [ "$2" -eq 73 ] && [ "$3" -eq 70 ] && [ "$4" -eq 70 ] \
          && [ "$9" -eq 87 ] && [ "${10}" -eq 69 ] && [ "${11}" -eq 66 ] && [ "${12}" -eq 80 ] || return 1
        if [ "${13}" -eq 86 ] && [ "${14}" -eq 80 ] && [ "${15}" -eq 56 ] && [ "${16}" -eq 32 ]; then
          [ "$#" -ge 30 ] && [ $(( ${21} & 1 )) -eq 0 ] \
            && [ "${24}" -eq 157 ] && [ "${25}" -eq 1 ] && [ "${26}" -eq 42 ] || return 1
          img_w=$(( ((${28} << 8) | ${27}) & 16383 ))
          img_h=$(( ((${30} << 8) | ${29}) & 16383 ))
        elif [ "${13}" -eq 86 ] && [ "${14}" -eq 80 ] && [ "${15}" -eq 56 ] && [ "${16}" -eq 76 ]; then
          [ "${21}" -eq 47 ] || return 1
          local bits=$(( ${22} | (${23} << 8) | (${24} << 16) | (${25} << 24) ))
          img_w=$(( (bits & 16383) + 1 ))
          img_h=$(( ((bits >> 14) & 16383) + 1 ))
        elif [ "${13}" -eq 86 ] && [ "${14}" -eq 80 ] && [ "${15}" -eq 56 ] && [ "${16}" -eq 88 ]; then
          [ "$#" -ge 30 ] || return 1
          img_w=$(( (${25} | (${26} << 8) | (${27} << 16)) + 1 ))
          img_h=$(( (${28} | (${29} << 8) | (${30} << 16)) + 1 ))
        else
          return 1
        fi
      fi
      ;;
    jpg|jpeg)
      local dims=""
      if command -v python3 >/dev/null; then
        dims=$(python3 - "$f" 2>/dev/null <<'PY'
import struct, sys
with open(sys.argv[1], 'rb') as fh:
    if fh.read(2) != b'\xff\xd8':
        sys.exit(1)
    while True:
        b = fh.read(1)
        while b == b'\xff':
            b = fh.read(1)
        if not b:
            sys.exit(1)
        m = b[0]
        if m in (0xD9, 0xDA):
            sys.exit(1)
        if m == 0x01 or 0xD0 <= m <= 0xD7:
            continue
        raw_len = fh.read(2)
        if len(raw_len) != 2:
            sys.exit(1)
        seg_len = struct.unpack('>H', raw_len)[0]
        if seg_len < 2:
            sys.exit(1)
        if 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
            data = fh.read(5)
            if len(data) != 5:
                sys.exit(1)
            h, w = struct.unpack('>HH', data[1:5])
            print(f"{w} {h}")
            sys.exit(0)
        fh.seek(seg_len - 2, 1)
PY
        ) || return 1
      elif command -v sips >/dev/null; then
        dims=$(sips -g pixelWidth -g pixelHeight "$f" 2>/dev/null | awk '/pixelWidth:/{w=$2} /pixelHeight:/{h=$2} END{if (w && h) print w, h}')
      elif command -v magick >/dev/null; then
        dims=$(magick identify -format '%w %h' "${f}[0]" 2>/dev/null)
      else
        return 1
      fi
      read -r img_w img_h img_extra <<< "$dims"
      [ -z "${img_extra:-}" ] || return 1
      case "${img_w:-}" in ''|*[!0-9]*) return 1;; esac
      case "${img_h:-}" in ''|*[!0-9]*) return 1;; esac
      ;;
    *) return 1;;
  esac
  [ "$img_w" -gt 0 ] && [ "$img_h" -gt 0 ]
}

if [ "$osz" -le "$target" ]; then
  case "$ext" in
    png|jpg|jpeg|webp)
      if read_image_dims && [ "$img_w" -le "$edge" ] && [ "$img_h" -le "$edge" ]; then
        exit 0
      fi
      ;;
  esac
fi

d=$(mktemp -d); out="$d/out.$ext"
trap '[ -n "${d:-}" ] && rm -rf "$d"' EXIT

resize_still() { # $1 in, $2 out (png)
  if command -v magick >/dev/null; then magick "$1" -resize "${edge}x${edge}>" "$2"
  elif command -v sips >/dev/null; then /bin/cp -f "$1" "$2" && sips -Z "$edge" "$2" >/dev/null 2>&1
  else /bin/cp -f "$1" "$2"; fi
}

case "$ext" in
  png)
    resize_still "$f" "$d/r.png"
    if ! (command -v pngquant >/dev/null && pngquant --quality=40-85 --speed 1 --force --output "$out" "$d/r.png" 2>/dev/null); then
      /bin/cp -f "$d/r.png" "$out"
    fi
    ;;
  jpg|jpeg)
    if command -v magick >/dev/null; then magick "$f" -resize "${edge}x${edge}>" -quality 82 "$out"; fi
    ;;
  webp)
    if command -v dwebp >/dev/null && dwebp "$f" -o "$d/r.png" >/dev/null 2>&1; then
      resize_still "$d/r.png" "$d/r2.png"
      cwebp -q 80 -m 6 "$d/r2.png" -o "$out" >/dev/null 2>&1
    fi  # animated webp: dwebp fails, file passes through
    ;;
  gif)
    # Two attempts, smallest wins: plain lossy, and resize to the 800px
    # display budget (the content column is narrower than that anyway).
    # Already-optimized gifs can GROW under blind lossy; keep-if-smaller
    # below guards every path.
    if command -v gifsicle >/dev/null; then
      gifsicle -O3 --lossy=200 --colors 128 "$f" -o "$out" 2>/dev/null
      gifsicle -O3 --lossy=200 --colors 128 --resize-fit-width 800 "$f" -o "$d/s.gif" 2>/dev/null
      if [ -s "$d/s.gif" ]; then
        if [ ! -s "$out" ] || [ "$(stat -f%z "$d/s.gif" 2>/dev/null || stat -c%s "$d/s.gif")" -lt "$(stat -f%z "$out" 2>/dev/null || stat -c%s "$out")" ]; then
          /bin/cp -f "$d/s.gif" "$out"
        fi
      fi
    fi
    ;;
  mp4|mov)
    command -v ffmpeg >/dev/null && ffmpeg -nostdin -y -i "$f" -vf "scale='min(1280,iw)':-2" -c:v libx264 -crf 30 -preset medium -c:a aac -b:a 96k -movflags +faststart "$out" >/dev/null 2>&1
    ;;
  pdf)
    command -v gs >/dev/null && gs -q -sDEVICE=pdfwrite -dPDFSETTINGS=/ebook -dNOPAUSE -dBATCH -o "$out" "$f" 2>/dev/null
    ;;
  *) exit 0;;
esac

warn_oversize() { # $1 file; rasters only, the 200 KB target (500 KB for talk slides)
  case "$ext" in png|jpg|jpeg|gif|webp|avif) ;; *) return 0;; esac
  local sz; sz=$(stat -f%z "$1" 2>/dev/null || stat -c%s "$1")
  [ "$sz" -le "$target" ] || echo "::warning file=$1::$1 is $sz bytes, over the $target byte raster target; shrink it or crop it"
}

[ -s "$out" ] || { warn_oversize "$f"; exit 0; }
nsz=$(stat -f%z "$out" 2>/dev/null || stat -c%s "$out")
if [ "$nsz" -lt $((osz * 90 / 100)) ]; then
  /bin/cp -f "$out" "$f"
  echo "compressed $f: $osz -> $nsz"
fi
warn_oversize "$f"
