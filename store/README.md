# 클립도크 Chrome 웹스토어 게시 준비

## 참고한 유사 프로그램

| 프로그램 | 참고한 방식 | 클립도크 적용 |
| --- | --- | --- |
| [Video DownloadHelper](https://chromewebstore.google.com/detail/video-download-helper/lmjnegcaeklhafolokijcfjliaokphfk) | 첫 문단에서 형식과 YouTube 제한을 밝힙니다. | 지원 형식과 저장 결과를 첫 문단에 쓰고, 지원 범위에 YouTube 제한을 표시합니다. |
| [CocoCut](https://chromewebstore.google.com/detail/video-downloader-cococut/ekhbcipncbkfpkaianbjbcbmfehjflpf) | 스트림 조각이 MP4 하나로 저장된다는 결과를 설명합니다. | HLS·DASH 조각과 최종 MP4를 연결하고, 설치 후 사용 순서를 세 단계로 보여 줍니다. |
| [FetchV](https://chromewebstore.google.com/detail/fetchv-video-downloader-f/nfmmmhanepmpifddlkkmihkalkoekpfd) | 썸네일, 화질 선택, 브라우저 내 처리와 지원 범위를 구체적으로 설명합니다. | 실제로 제공하는 검색·썸네일·화질 및 음성 선택만 소개하고, 로컬 처리와 파일 요청에 쓰는 권한을 설명합니다. |

## 스토어 소개 초안

| 항목 | 한국어 | English |
| --- | --- | --- |
| 이름 | 동영상 다운로더 – 클립도크 | Video Downloader – Clip Dock |
| 짧은 설명 | 현재 탭의 동영상과 HLS·DASH 스트림을 찾아 저장합니다. | Find and save videos and HLS/DASH streams from the current tab. |

### 한국어

클립도크는 현재 Chrome 탭에서 저장 권한이 있는 MP4·WebM 같은 동영상과 HLS·DASH 다시보기 스트림을 찾습니다. 스트림을 선택하면 조각을 받아 MP4 한 파일로 모아 Chrome 다운로드에 추가합니다.

1. 영상이 있는 탭에서 재생을 시작하고 클립도크를 엽니다.
2. 제목과 썸네일로 원하는 항목을 확인합니다. 목록에 영상이 많으면 이름·출처·형식으로 검색합니다.
3. 파일은 **저장**, HLS·DASH는 **합쳐서 저장**을 누릅니다. 스트림은 작업 탭에서 진행률을 볼 수 있고, 화질이나 음성을 바꿔 다시 저장할 수 있습니다.

시크릿 모드에서 허용하면 같은 모드에서 다운로드를 처리합니다. 영상 조각을 합치는 작업은 Chrome 안에서 이루어집니다. 본인이 제작했거나 저장을 허락받은 영상에 사용하세요. YouTube 영상, DRM 보호 영상, 실시간 스트림은 지원하지 않습니다.

### English

Clip Dock finds videos in the current Chrome tab, including direct files such as MP4 and WebM and supported on-demand HLS and DASH streams. It assembles a stream’s segments into one MP4 and adds it to Chrome Downloads.

1. Start playing a video and open Clip Dock.
2. Identify it by its title or thumbnail. When several videos appear, search by name, source, or format.
3. Select **Save** for a file or **Merge and save** for a stream. Follow the progress in the download tab. To save another copy, choose a different quality or audio track.

With Incognito access enabled, downloads started there run in the same mode. Chrome assembles the video locally. Use Clip Dock for content you own or have permission to download. YouTube videos, DRM-protected videos, and live streams are unsupported.

## 개인정보 및 권한 입력 초안

**Single purpose** — Find videos the user can save from the current Chrome tab and download the selected file or on-demand stream. The extension combines stream segments into one local MP4.

| 권한 | 설명 |
| --- | --- |
| `downloads` | Saves the selected video through Chrome Downloads and tracks completion or cancellation. |
| `storage` | Keeps detected media candidates by tab and connects each source tab to its download job using Chrome session storage. |
| `webNavigation` | Identifies player frames for rescans and clears tab-specific candidates when the user navigates. |
| `webRequest` | Identifies playable files and HLS or DASH responses using media URLs and response types, including cases where the URL has no filename extension. |
| HTTP(S) site access | Examines video elements inside permitted pages and frames, and fetches the selected media from its original host or content delivery server. The site and media host may be different. |

**Remote code** — No. The ZIP includes the extension and its media library. The extension fetches the selected stream’s media and playlist data from its source.

**Data handling** — Media request URLs, response information, video details, and previews are handled in Chrome to identify a video and save it. Chrome may include the applicable site cookies when requesting the media. 탭별 목록은 Chrome 세션 저장소에 두고 페이지를 이동하거나 탭을 닫을 때 정리합니다.

| 대시보드에서 대조할 데이터 항목 | 실제 처리 내용 |
| --- | --- |
| Web history | 현재 탭 및 플레이어 프레임의 출처, 감지한 미디어 URL |
| Website content | 동영상 제목, 썸네일, 선택한 파일 또는 스트림 조각 |

공개 범위는 위 데이터의 브라우저 내 처리를 포함합니다. 광고 데이터에 관한 설명은 도움말 사이트의 실제 광고 게시 상태에 맞춰 개인정보 안내를 확인합니다.

- [영어 개인정보 처리 안내](https://gyutae-kim.github.io/clip-dock/en/privacy.html) · [한국어 개인정보 처리 안내](https://gyutae-kim.github.io/clip-dock/privacy.html)
- [Chrome 웹스토어 개인정보 입력 가이드](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy) · [기기 내 데이터 처리 공개 가이드](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)

## 제출 파일과 게시 순서

```sh
python3 store/package.py
python3 store/package.py --output .runtime/clip-dock-store/clip-dock.zip
```

첫 명령은 매니페스트, 현지화된 이름·설명, 아이콘, 확장 파일을 점검합니다. 두 번째 명령은 같은 검증을 수행하고 루트에 `manifest.json`이 있는 제출용 ZIP을 생성합니다.

1. 도움말 사이트의 광고 작업이 완료되면 공개 개인정보 페이지에서 확장 프로그램의 데이터 처리와 도움말 사이트에서 사용하는 광고 데이터 안내를 확인합니다.
2. 스토어에 사용할 440×280 프로모션 이미지와 1280×800 또는 640×400 스크린샷을 확정합니다. 예제 영상의 썸네일·검색 결과와 MP4 저장 완료 화면을 우선 사용합니다.
3. 공개할 커밋의 ZIP을 생성하고 Chrome에서 예제 파일·HLS·DASH 저장, 시크릿 모드, 지원하지 않는 YouTube 페이지를 확인합니다.
4. 개발자 대시보드에 항목 설명, URL, 이미지, 데이터 공개 내용과 권한 사유를 입력한 뒤 심사를 요청합니다.

[확장 프로그램 패키지 준비](https://developer.chrome.com/docs/webstore/prepare) · [Chrome 웹스토어 이미지 규격](https://developer.chrome.com/docs/webstore/images)
