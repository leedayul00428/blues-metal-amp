# EVO AMP — Blues & Metal Guitar Amp Simulator PWA

갤럭시 탭(Android Chrome) + **Audient EVO 4 (USB-C)** 환경에 맞춰 제작된 개인용 블루스·메탈 일렉기타 앰프 시뮬레이터 오프라인 PWA입니다.

**Native Android APK 다운로드 (초저지연 C++ AAudio · 갤럭시 탭 S12 추천 · v1.0.1):**  
https://leedayul00428.github.io/blues-metal-amp/downloads/EVO-AMP-Native-v1.0.1-arm64.apk

**Web PWA (GitHub Pages):** https://leedayul00428.github.io/blues-metal-amp/

> **왜 Native APK인가요?** Android Chrome 웹 브라우저는 OS 구조상 `getUserMedia` 왕복 지연 하한선(~20~45ms)이 있습니다. `android/` 네이티브 앱은 **Android NDK C++17 AAudio Full-Duplex (`LOW_LATENCY` + `EXCLUSIVE`)** 와 **0ms 지연 ARM64 NEON FIR 캐비닛 IR 컨볼버**로 브라우저 지연을 완전히 제거합니다.

## 주요 기능

1. **Audient EVO 4 초저지연 오디오 I/O & 안전장치**
   - `48 kHz`, `latencyHint: 'interactive'`
   - `echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false` (원음 DI 입력)
   - 전면 JFET 악기 입력(**Ch 1 / Left**) 모노 추출 → 좌우(**L+R**) 스테레오 출력
   - **USB 분리 감지 시 즉시 자동 음소거(Safety Mute)** 로 갤럭시 탭 내장 마이크 전환 하울링 방지
   - AudioWorklet **-0.3 dBFS 브릭월 출력 리미터** & **Screen Wake Lock**
2. **블루스·메탈 풀 DSP 체인**
   - **AudioWorklet 노이즈 게이트**: 사이드체인 HPF + 히스테리시스 + 홀드 타임
   - **TS-808 오버드라이브/부스터**: 720Hz 로우 타이트닝, 4x 소프트 다이오드 클리핑, 클린 블렌드, 미드 험프
   - **2채널 4x 오버샘플링 앰프 헤드 (`AudioWorklet`)**: 검증된 3단 Gazsi Elliptic 하프밴드 IIR 4x 오버샘플링 (`BLUES` / `METAL`, Gain · Bass · Mid · Treble · Presence · Master)
   - **캐비닛 IR 컨볼버**: 내장 48 kHz `.wav` IR (`1x12 Blues Open`, `4x12 Metal V30`) + 커스텀 `.wav` IndexedDB 오프라인 업로드 + Lo/Hi-Cut
   - **스프링 리버브**: 스테레오 스프링 탱크 IR + Mix / Decay / Tone
   - **스테레오 솔로 핑퐁 딜레이**: Tap Tempo + `1/4 · 1/8 · .1/8` 박자 분할
3. **크로매틱 튜너 & 내장 TEST DI 리프**
   - **AudioWorklet YIN 피치 감지**: `Standard`, `Eb`, `Drop D`, `Drop C` 지원 + 사일런트 튜닝
   - **TEST DI 리프**: 오디오 인터페이스 없이 테스트할 수 있는 물리 모델링 기타 DI (`DI BLUES` / `DI METAL D`)
4. **갤럭시 탭 가로 원스크린 터치 UI & 오프라인 PWA**
   - 수직 드래그 터치 노브(더블탭 기본값 초기화)
   - 4슬롯 원터치 프리셋(`Blues Clean`, `Blues Lead`, `Metal Rhythm`, `Metal Solo`) + `localStorage` 자동 저장
   - Audient EVO 4 세팅 가이드 모달 & Service Worker 기반 완전 오프라인 PWA

## 로컬 실행

```bash
python3 -m http.server 4173
```
