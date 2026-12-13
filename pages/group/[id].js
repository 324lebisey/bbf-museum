import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';

const TOTAL_DAYS_BY_MONTH = {
  '7월': 27, '8월': 26, '9월': 26, '10월': 27, '11월': 23
};
const TOTAL_150_DAYS = Object.values(TOTAL_DAYS_BY_MONTH).reduce((sum, days) => sum + days, 0); // 129 통독일

// 최종 통독률: check_date는 달력 날짜가 아닌 월별 통독 일차다.
// 유효한 129일의 체크만 현재 명단 기준으로 중복 없이 집계한다.
function getFinalReadingCounts(members, logs) {
  const datesByName = new Map(members.map(m => [m.name, new Set()]));
  for (const l of logs) {
    const dates = datesByName.get(l.member_name);
    if (!dates || !/^2026-(07|08|09|10|11)-\d{2}$/.test(l.check_date)) continue;
    const [, month, day] = l.check_date.split('-');
    if (Number(day) < 1 || Number(day) > TOTAL_DAYS_BY_MONTH[Number(month) + '월']) continue;
    dates.add(l.check_date);
  }
  return new Map(Array.from(datesByName, ([name, dates]) => [name, dates.size]));
}

function getFinalPercent(checked, goal) {
  if (goal <= 0) return 0;
  if (checked === goal) return 100;
  return Math.min(Number((checked / goal * 100).toFixed(1)), 99.9);
}

const LIT_THRESHOLD = 90; // 90~99%는 은색(#D4D4D8)으로 표시. 100%만 금색(#FFD700) + 글로우 + ✓. 미만은 기존 회색
// Neon 무료 티어 대응: window focus 재조회 최소 간격. 폴링 금지 원칙(정본 §6)의 짝.
// 2,000명 규모에서 alt-tab마다 2쿼리가 나가면 DB가 사실상 상시 깨어 CU-h가 월말 전 소진된다.
const FOCUS_REFETCH_COOLDOWN_MS = 3 * 60 * 1000; // 3분

// ── 조장 모드(체크판 잠금 해제) 세션 ──────────────────
// 조장이 요청한 조만 group_settings.check_lock = true 가 되고, 그 조는 체크/언체크에
// 서버가 조장 PIN(= 명단 저장에 쓰는 roster_pin)을 요구한다.
// 인증에 성공하면 PIN을 브라우저에 저장해 매번 입력하지 않게 한다.
// ⚠️ 키에 조 번호를 붙인다(`bbf_pin_87`). 운영자 모드 localStorage 사고(정본 §4.9)의 원인은
//    '브라우저 전역 플래그 + 화면에 안 보임'이었다. 여기선 조별로만 열리고,
//    열려 있으면 헤더에 배지가 뜬다 → 상태가 눈에 보인다.
const PIN_STORE_KEY = (gid) => 'bbf_pin_' + gid;
const PIN_SESSION_EXPIRES_AT = new Date('2026-11-28T00:00:00+09:00').getTime(); // 프로그램 종료 후 자동 만료

// ── 운영자 모드 ────────────────────────────────────────
// 모자이크 타일 → 타 조 이동은 운영자만. 일반 참여자는 조 번호·진행률 표시까지만 된다.
//
// 판정 기준은 '지금 주소에 ?admin=<ADMIN_KEY>가 붙어 있는가' 딱 하나다.
//   진입(북마크 권장): https://bbf-museum.vercel.app/group/87?admin=bbf-admin-2026
//   해제: 주소에서 ?admin=... 를 떼면 즉시 일반 사용자
//
// ⚠️ localStorage에 저장하지 않는다. 저장 방식은 링크를 한 번 누른 순간 그 브라우저의
//    '모든' 방문이 운영자가 되고, 화면만 봐서는 그 사실을 알 수 없어 디버깅이 불가능했다.
//    주소가 곧 상태 = 눈으로 보이는 상태.
// ⚠️ 이것은 '보안'이 아니라 '오진입 방지 게이트'다. 키는 클라이언트 번들에 그대로 들어가고,
//    주소를 직접 치면 누구나 /group/59로 들어갈 수 있다. 실제 차단은 서버측 PIN 게이트가 필요.
const ADMIN_KEY = 'bbf-admin-2026';
const ADMIN_QUERY = '?admin=' + ADMIN_KEY;
// 타일에서 타 조로 넘어갈 때 쓰는 주소. &tab=group이 붙으면 도착지에서 전시관으로 튕기지 않고
// 그 조의 '우리 조 작품'(체크판)이 바로 열린다 — 타일을 누르는 목적이 그 조를 들여다보는 것이므로.
// 운영자 권한(?admin=)은 그대로 따라가므로 거기서 다시 전시관 탭을 눌러 다음 조로 넘어갈 수 있다.
const ADMIN_TOUR_QUERY = ADMIN_QUERY + '&tab=group';

// ── 명화 배치 ─────────────────────────────────────────────────────────
// 한 달에 그림이 걸리는 자리는 셋이고, 8월부터는 자리마다 다른 그림을 건다.
//   ① 우리 조 작품 탭 (조별 진도)        → ARTWORKS
//   ② 이달의 명화 전시관 상단 (전체 진도) → ARTWORKS_EXHIBIT, 키 없으면 ARTWORKS로 폴백
//   ③ 전시관 하단 94개조 모자이크        → ARTWORKS_MOSAIC,  키 없으면 ARTWORKS로 폴백
// 오버라이드에 없는 달은 지금까지와 100% 동일하게 동작한다 (7·11월 무변경).
const ARTWORKS = {
  '150일': 'https://upload.wikimedia.org/wikipedia/commons/1/17/JEAN-FRAN%C3%87OIS_MILLET_-_El_%C3%81ngelus_%28Museo_de_Orsay%2C_1857-1859._%C3%93leo_sobre_lienzo%2C_55.5_x_66_cm%29.jpg',
  '7월': 'https://upload.wikimedia.org/wikipedia/commons/5/5b/Michelangelo_-_Creation_of_Adam_%28cropped%29.jpg',
  // 포인터 《솔로몬 왕을 방문한 시바 여왕》 (왕상 10장)
  // public/august-group.jpg → 위키미디어 직링크로 이전 (Vercel Fast Data Transfer 절감).
  // 로컬 사본은 백업으로 public/에 남겨 둔다 — 참조하지 않으면 전송 비용이 0이다.
  '8월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/43/%27The_Visit_of_the_Queen_of_Sheba_to_King_Solomon%27%2C_oil_on_canvas_painting_by_Edward_Poynter%2C_1890%2C_Art_Gallery_of_New_South_Wales.jpg/1920px-%27The_Visit_of_the_Queen_of_Sheba_to_King_Solomon%27%2C_oil_on_canvas_painting_by_Edward_Poynter%2C_1890%2C_Art_Gallery_of_New_South_Wales.jpg',
  // 로세티 《신부 (사랑하는 이)》 (아가). public/september.jpg → 위키미디어 직링크로 이전.
  // ⚠️ 이 파일은 액자까지 함께 찍힌 스캔본이다. 액자 인셋(16.2/17.5/16.2/17.7)과 마스크 중심
  //    49% 28%가 이 스캔본 기준이므로, 파일을 바꾸면 mask-lab.html로 전부 다시 잡아야 한다.
  '9월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/f/fb/Dante_gabriel_rossetti%2C_l%27amata_%28la_sposa%29%2C_1865-66.jpg/1920px-Dante_gabriel_rossetti%2C_l%27amata_%28la_sposa%29%2C_1865-66.jpg',
  '10월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/5/51/Transfiguration_Raphael.jpg/960px-Transfiguration_Raphael.jpg',
  '11월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/48/The_Last_Supper_-_Leonardo_Da_Vinci_-_High_Resolution_32x16.jpg/3840px-The_Last_Supper_-_Leonardo_Da_Vinci_-_High_Resolution_32x16.jpg'
};

// ② 전시관 상단 오버라이드
const ARTWORKS_EXHIBIT = {
  // 클로드 로랭 《시바 여왕의 승선》 (왕상 10장)
  // public/august-exhibit.jpg → 위키미디어 직링크로 이전. 원본이 1920px 미만이라 1280px가 최대치.
  // 전시관 표시 폭이 max-w-5xl(≈1024px)이므로 충분하다.
  // ⚠️ 커먼즈에 이 그림의 스캔본이 여러 개다(WGA판 등). 파일을 바꾸면 프레임이 달라져
  //    마스크 중심 44% 49%가 어긋나므로, 교체 시 mask-lab.html로 좌표를 다시 잡을 것.
  '8월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/8/81/Claude_Lorrain_008.jpg/1280px-Claude_Lorrain_008.jpg',
  // 아르테미시아 젠틸레스키 《아하수에로 앞의 에스더》 (에스더 5장)
  '9월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/bf/Gentileschi%2C_Artemisia_-_Esther_before_Ahasuerus_-_c._1628%E2%80%931635.jpg/1280px-Gentileschi%2C_Artemisia_-_Esther_before_Ahasuerus_-_c._1628%E2%80%931635.jpg',
  // 루벤스 《동방박사의 경배》 (마 2장, 10/22). 프라도 미술관 소장본(1609, 1628-29 개작).
  // /august.jpg → 위키미디어 직링크로 이전 (Vercel Fast Data Transfer 절감). 로컬 사본은 백업으로만 남긴다.
  // ⚠️ 리빌 중심 18% 67%는 이 그림 기준 좌표. 파일을 바꾸면 프레임이 달라지므로 mask-lab.html로 다시 잡을 것.
  '10월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/5/54/La_adoraci%C3%B3n_de_los_Reyes_Magos_%28Rubens%2C_Prado%29.jpg/1280px-La_adoraci%C3%B3n_de_los_Reyes_Magos_%28Rubens%2C_Prado%29.jpg',
};

// ③ 모자이크 오버라이드. 7·11월은 키가 없어 ARTWORKS로 폴백된다.
const ARTWORKS_MOSAIC = {
  // 루벤스 《솔로몬의 재판》 (왕상 3장). 모자이크는 타일당 가로 1/14로 잘린 뒤 backgroundSize로
  // 1400% 확대해 쓰므로 원본 해상도를 키워도 화질 이득이 없다 → 1920px 대신 1280px.
  // (URL의 숫자만 바꾸면 위키미디어가 어떤 폭이든 즉시 생성해 준다)
  '8월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/4d/Peter_Paul_Rubens_-_The_Judgement_of_Solomon_-_Google_Art_Project.jpg/1280px-Peter_Paul_Rubens_-_The_Judgement_of_Solomon_-_Google_Art_Project.jpg',
  // 에드워드 힉스 《평화로운 왕국》 (사 11장). 모자이크는 타일당 1/14로 잘려 1400% 확대되므로
  // 원본 해상도를 키워도 이득이 없다 → 1280px.
  '9월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/62/Edward_Hicks_-_Peaceable_Kingdom.jpg/1280px-Edward_Hicks_-_Peaceable_Kingdom.jpg',
  // 반 고흐 《선한 사마리아인 (들라크루아 모작)》 (눅 10장, 10/31). 1890, 크뢸러-뮐러 미술관.
  // 원본 4000×4881 세로형. 모자이크 컨테이너는 로드된 그림의 실제 비율을 따르므로 세로형도 그대로 동작한다.
  '10월': 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b1/Vincent_van_Gogh_-_The_Good_Samaritan%2C_1890_-_Google_Art_Project.jpg/1280px-Vincent_van_Gogh_-_The_Good_Samaritan%2C_1890_-_Google_Art_Project.jpg',
};

// 탭·월 → 실제로 걸 그림. 폴백은 항상 ARTWORKS.
const getArtwork = (tab, month) => {
  if (tab === '150일 대장정') return ARTWORKS['150일'];
  if (tab === '이달의 명화 전시관') return ARTWORKS_EXHIBIT[month] || ARTWORKS[month];
  return ARTWORKS[month];
};
const getMosaicArtwork = (month) => ARTWORKS_MOSAIC[month] || ARTWORKS[month];
// ─────────────────────────────────────────────────────────────────────

// ── 일일 통독 범위표 (키: '월-일' 실제 달력 날짜, 주일 제외) ──────────
// 날짜 헤더 호버(PC)/탭(모바일) 시 툴팁으로 표시. 정적 상수라 DB·API 불필요.
const READING_PLAN = {
  // 7월
  '7-1': '창 1-11', '7-2': '창 12-21', '7-3': '창 22-28', '7-4': '창 29-35',
  '7-6': '창 36-42', '7-7': '창 43-50', '7-8': '출 1-7', '7-9': '출 8-15',
  '7-10': '출 16-23', '7-11': '출 24-31', '7-13': '출 32-40', '7-14': '레 1-8',
  '7-15': '레 9-15', '7-16': '레 16-23', '7-17': '레 24-27, 민 1-3', '7-18': '민 4-10',
  '7-20': '민 11-18', '7-21': '민 19-26', '7-22': '민 27-34', '7-23': '민 35-36, 신 1-5',
  '7-24': '신 6-14', '7-25': '신 15-24', '7-27': '신 25-32', '7-28': '신 33-34, 수 1-6',
  '7-29': '수 7-15', '7-30': '수 16-24', '7-31': '삿 1-6',
  // 8월
  '8-1': '삿 7-13', '8-3': '삿 14-21', '8-4': '룻, 삼상 1-4', '8-5': '삼상 5-12',
  '8-6': '삼상 13-19', '8-7': '삼상 20-27', '8-8': '삼상 28-31, 삼하 1-5', '8-10': '삼하 6-13',
  '8-11': '삼하 14-19', '8-12': '삼하 20-24, 왕상 1-2', '8-13': '왕상 3-8', '8-14': '왕상 9-13',
  '8-15': '왕상 14-19', '8-17': '왕상 20-22, 왕하 1-3', '8-18': '왕하 4-10', '8-19': '왕하 11-17',
  '8-20': '왕하 18-25', '8-21': '대상 1-6', '8-22': '대상 7-13', '8-24': '대상 14-23',
  '8-25': '대상 24-29, 대하 1-2', '8-26': '대하 3-11', '8-27': '대하 12-21', '8-28': '대하 22-30',
  '8-29': '대하 31-36', '8-31': '스 1-10',
  // 9월
  '9-1': '느 1-8', '9-2': '느 9-13', '9-3': '에 1-10, 욥 1-3', '9-4': '욥 4-16',
  '9-5': '욥 17-30', '9-7': '욥 31-42', '9-8': '시 1편-24편', '9-9': '시 25편-41편',
  '9-10': '시 42편-60편', '9-11': '시 61편-78편', '9-12': '시 79편-94편', '9-14': '시 95편-110편',
  '9-15': '시 111편-129편', '9-16': '시 130편-150편, 잠 1-3', '9-17': '잠 4-15', '9-18': '잠 16-26',
  '9-19': '잠 27-31, 전 1-7', '9-21': '전 8-12, 아가서', '9-22': '사 1-12', '9-23': '사 13-24',
  '9-24': '사 25-34', '9-25': '사 35-43', '9-26': '사 44-54', '9-28': '사 55-66',
  '9-29': '렘 1-7', '9-30': '렘 8-15',
  // 10월
  '10-1': '렘 16-23', '10-2': '렘 24-31', '10-3': '렘 32-39', '10-5': '렘 40-46',
  '10-6': '렘 47-52', '10-7': '애가, 겔 1-5', '10-8': '겔 6-14', '10-9': '겔 15-21',
  '10-10': '겔 22-29', '10-12': '겔 30-36', '10-13': '겔 37-43', '10-14': '겔 44-48, 단 1-2',
  '10-15': '단 3-9', '10-16': '단 10-12, 호 1-9', '10-17': '호 10-14, 요엘, 암 1-5',
  '10-19': '암 6-9, 오바댜, 요나', '10-20': '미가, 나훔, 하박국, 스바냐', '10-21': '학개, 스가랴 1-12',
  '10-22': '스가랴 13-14, 말라기, 마 1-5', '10-23': '마 6-12', '10-24': '마 13-19',
  '10-26': '마 20-26', '10-27': '마 27-28, 막 1-4', '10-28': '막 5-11', '10-29': '막 12-16',
  '10-30': '눅 1-6', '10-31': '눅 7-11',
  // 11월
  '11-2': '눅 12-17', '11-3': '눅 18-23', '11-4': '눅 24, 요 1-5', '11-5': '요 6-10',
  '11-6': '요 11-16', '11-7': '요 17-21, 행 1-2', '11-9': '행 3-9', '11-10': '행 10-15',
  '11-11': '행 16-22', '11-12': '행 23-28', '11-13': '롬 1-11', '11-14': '롬 12-16, 고전 1-4',
  '11-16': '고전 5-14', '11-17': '고전 15-16, 고후 1-8', '11-18': '고후 9-13, 갈라디아서',
  '11-19': '에베소서, 빌립보서', '11-20': '골로새서, 살전, 살후', '11-21': '딤전, 딤후, 디도서, 빌레몬서',
  '11-23': '히 1-7', '11-24': '히 8-13, 야고보서, 벧전', '11-25': '벧후, 요123, 유다서',
  '11-26': '계 1-12', '11-27': '계 13-22',
};
// ─────────────────────────────────────────────────────

// ── 일차(주일 제외) 유틸 ──────────────────────────────
const MONTH_ORDER = ['7월', '8월', '9월', '10월', '11월'];

// ── 월 개방 제어 ──────────────────────────────────────
// 오늘(KST) 기준으로 "이미 시작된 달"만 탭에 연다. 수동 설정 없음 — 10월 1일이 되면 10월이 자동으로 열린다.
// TOTAL_DAYS_BY_MONTH는 일차 계산의 원천이므로 손대지 않는다.
// 목적: (1) 빈 달의 allGroups 풀스캔 차단 — 월별 캐시 키라 클릭 1회 = 전체 스캔 1회
//       (2) 안 쓰는 명화 프리로드 제거 (Vercel 전송량)
//       (3) 텅 빈 달을 보고 "기록이 사라졌다"는 문의 차단
// ⚠️ 오늘 날짜에 의존하므로 모듈 상수가 아니라 mount effect에서 계산해 state에 넣는다
//    (모듈 상수로 두면 빌드 시점 값이 프리렌더 HTML에 구워진다).
// ※ 달력 날짜(오늘)로 '열린 달'을 정하는 것일 뿐, check_date(통독일 일차 인덱스)와는 무관하다.
const getKstNow = () => {
  const k = new Date(Date.now() + 9 * 60 * 60 * 1000); // UTC 필드로 읽으면 KST
  return { year: k.getUTCFullYear(), month: k.getUTCMonth() + 1 };
};

const getOpenMonths = () => {
  const { year, month } = getKstNow();
  if (year > 2026) return MONTH_ORDER;                 // 프로그램 종료 후: 전체
  if (year < 2026 || month < 7) return [MONTH_ORDER[0]]; // 시작 전: 첫 달만
  return MONTH_ORDER.filter(l => Number(l.replace('월', '')) <= month);
};

// 진입 시 기본으로 열릴 달 = 오늘이 속한 달.
// 반드시 openMonths 안에서만 고른다 — 개방되지 않은 달을 초기값으로 잡으면
// 월 버튼이 렌더되지 않아 아무것도 선택 안 된 상태가 되고, 빈 달의 집계 쿼리가 나간다.
// 시작 전이면 첫 달, 프로그램 종료 후면 마지막 달로 클램프.
const getDefaultMonth = (openMonths) => {
  const { year, month } = getKstNow();
  const label = month + '월';
  if (year === 2026 && openMonths.includes(label)) return label;
  const beforeStart = year < 2026 || (year === 2026 && month < 7);
  return beforeStart ? openMonths[0] : openMonths[openMonths.length - 1];
};

// 해당 월의 통독일 실제 날짜 배열 — [i]가 (i+1)일차의 달력 날짜 (주일 제외)
const getReadingDates = (monthLabel) => {
  const m = Number(monthLabel.replace('월', ''));
  const lastDay = new Date(2026, m, 0).getDate();
  const arr = [];
  for (let d = 1; d <= lastDay; d++) {
    const dt = new Date(2026, m - 1, d);
    if (dt.getDay() !== 0) arr.push(dt); // 주일(0) 제외
  }
  return arr;
};

// 저장된 값('2026-MM-일차')을 프로그램 전체 누적 일차로 변환 (7월 1일차 = 1)
const toGlobalIndex = (checkDate) => {
  const [, mm, dd] = checkDate.split('-').map(Number);
  let idx = 0;
  for (const label of MONTH_ORDER) {
    if (Number(label.replace('월', '')) < mm) idx += TOTAL_DAYS_BY_MONTH[label];
  }
  return idx + dd;
};

// 오늘이 누적 몇 일차인지 (주일이면 직전 통독일까지 센 값)
const getTodayGlobalIndex = () => {
  const today = new Date();
  const mm = today.getMonth() + 1;
  let idx = 0;
  for (const label of MONTH_ORDER) {
    const m = Number(label.replace('월', ''));
    if (m < mm) { idx += TOTAL_DAYS_BY_MONTH[label]; continue; }
    if (m === mm) {
      for (let d = 1; d <= today.getDate(); d++) {
        if (new Date(2026, m - 1, d).getDay() !== 0) idx++;
      }
    }
    break;
  }
  return idx;
};
// ─────────────────────────────────────────────────────

// 실제 운영되는 94개 조 ID 목록. 17·22·26조는 인원이 많아 A/B로 나뉘어 있음
// (예: '17A', '17B') → 총 91개 번호 - 3개(분리) + 6개(A/B) = 94개 방
const SPLIT_GROUPS = new Set([17, 22, 26]);
const ALL_GROUP_IDS = (() => {
  const ids = [];
  for (let i = 1; i <= 91; i++) {
    if (SPLIT_GROUPS.has(i)) {
      ids.push(i + 'A', i + 'B');
    } else {
      ids.push(String(i));
    }
  }
  return ids;
})();

// ── 94개조 모자이크 컴포넌트: 이달의 명화 아래, 조별 진행률을 타일로 표시 ──
const MOSAIC_ROWS = 7;

// 94를 7행에 최대한 고르게 나눔 (예: 14,14,14,13,13,13,13 = 94) → 빈칸 없이 꽉 채움
function buildMosaicRowCounts(total, rows) {
  const base = Math.floor(total / rows);
  const remainder = total - base * rows;
  const counts = [];
  for (let r = 0; r < rows; r++) {
    counts.push(base + (r < remainder ? 1 : 0));
  }
  return counts;
}
const MOSAIC_ROW_COUNTS = buildMosaicRowCounts(94, MOSAIC_ROWS);

// 집계 데이터는 부모(GroupDashboard)가 받아 prop으로 내려준다.
// 타 조 갤러리 순회와 같은 데이터를 쓰므로, 여기서 따로 fetch하면 같은 달을 두 번 받게 된다.
function GroupMosaic({ groups, paintingSrc, currentGroupId, isAdmin, showFinalPercent }) {
  const mosaicGroups = groups || [];
  const [hoverGroup, setHoverGroup] = useState(null);
  const [tappedGroupId, setTappedGroupId] = useState(null); // 모바일: 1차 탭한 타일
  const [aspect, setAspect] = useState('16/9'); // 그림 원본 비율. 로드 후 실제 비율로 교체

  // 명화의 실제 가로/세로 비율을 읽어 모자이크 박스를 거기에 맞춤 (16:9 강제 안 함)
  useEffect(() => {
    if (!paintingSrc) return;
    const img = new Image();
    const apply = () => {
      if (img.naturalWidth && img.naturalHeight) {
        setAspect(img.naturalWidth + ' / ' + img.naturalHeight);
      }
    };
    img.onload = apply;
    img.src = paintingSrc;
    if (img.complete) apply(); // 이미 캐시됐으면 즉시 반영
  }, [paintingSrc]);

  if (mosaicGroups.length === 0) return null;

  const handleTileClick = (g) => {
    // 일반 참여자: 조 번호·진행률 표시까지만. 타 조로의 이동은 운영자 전용.
    if (!isAdmin) {
      setHoverGroup(g);
      setTappedGroupId(null);
      return;
    }
    // 1차 탭: 정보만 표시. 같은 타일을 다시 탭하면 그때 이동.
    if (tappedGroupId === g.groupId) {
      // 운영자 쿼리를 목적지에도 이어붙인다. 안 붙이면 다음 조에서 즉시 일반 사용자가 되어
      // 모자이크 순회가 한 번 만에 끊긴다 (localStorage를 쓰지 않으므로 주소가 유일한 상태).
      window.location.href = `/group/${g.groupId}${ADMIN_TOUR_QUERY}`;
      return;
    }
    setTappedGroupId(g.groupId);
    setHoverGroup(g);
  };

  let idx = 0;
  let selfPos = null;
  const rows = MOSAIC_ROW_COUNTS.map((colCount, rowIdx) => {
    const items = Array.from({ length: colCount }).map((_, colIdx) => {
      const g = mosaicGroups[idx];
      idx += 1;
      if (g && String(g.groupId) === String(currentGroupId)) {
        selfPos = { rowIdx, colIdx, colCount };
      }
      return { g, colIdx };
    });
    return { colCount, items };
  });

  // 월 전환 후 이전 월에 호버했던 데이터가 남아도 현재 집계만 표시한다.
  const displayGroup = hoverGroup && mosaicGroups.find(g => g.groupId === hoverGroup.groupId);

  return (
    <div className="mt-12">
      <div className="w-full max-w-xs mx-auto border-t border-[#27272A] mb-8" />
      <div className="text-[15px] font-bold text-[#52525B] font-mono tracking-widest uppercase mb-3 text-center">
        94개조 진행 현황
      </div>
      <div
        className="relative w-full rounded-xl overflow-hidden border border-[#27272A] flex flex-col"
        style={{ aspectRatio: aspect, background: '#000' }}
        onMouseLeave={() => { setHoverGroup(null); }}
      >
        {rows.map(({ colCount, items }, rowIdx) => (
          <div key={rowIdx} className="flex" style={{ flex: 1 }}>
            {items.map(({ g, colIdx }) => {
              if (!g) return null;
              const pct = g.percent;
              const isZero = pct <= 0;
              const bgPosX = colCount > 1 ? (colIdx / (colCount - 1)) * 100 : 0;
              const bgPosY = MOSAIC_ROWS > 1 ? (rowIdx / (MOSAIC_ROWS - 1)) * 100 : 0;

              return (
                <div
                  key={g.groupId}
                  onMouseEnter={() => setHoverGroup(g)}
                  onClick={() => handleTileClick(g)}
                  className={'relative ' + (isAdmin ? 'cursor-pointer' : 'cursor-default')}
                  style={{
                    flex: 1,
                    border: '0.5px solid rgba(0,0,0,0.5)',
                    background: isZero ? '#050505' : undefined,
                    backgroundImage: isZero ? 'none' : `url(${paintingSrc})`,
                    backgroundSize: isZero ? undefined : `${colCount * 100}% ${MOSAIC_ROWS * 100}%`,
                    backgroundPosition: isZero ? undefined : `${bgPosX}% ${bgPosY}%`,
                    filter: isZero ? 'none' : `grayscale(${100 - pct}%) brightness(${0.55 + pct / 250})`,
                  }}
                />
              );
            })}
          </div>
        ))}

        {selfPos && (
          <div
            className="absolute pointer-events-none"
            style={{
              left: `${(selfPos.colIdx / selfPos.colCount) * 100}%`,
              top: `${(selfPos.rowIdx / MOSAIC_ROWS) * 100}%`,
              width: `${(1 / selfPos.colCount) * 100}%`,
              height: `${(1 / MOSAIC_ROWS) * 100}%`,
              border: '3px solid #FFB366',
              boxShadow: '0 0 12px 2px rgba(255,179,102,0.9), inset 0 0 8px 1px rgba(255,179,102,0.5)',
              zIndex: 10,
            }}
          />
        )}
      </div>

      <div className={(showFinalPercent ? 'min-h-[76px]' : 'h-8') + ' text-center mt-2'}>
        {displayGroup && (showFinalPercent ? (
          <div>
            <div className="text-[17px] font-bold text-[#D4D4D8]">{displayGroup.groupId}조</div>
            <div className="flex justify-center gap-8 mt-1">
              <div>
                <div className="text-xs text-[#71717A]">11월 진도율</div>
                <div className="text-[22px] font-black text-[#E67E22]">{displayGroup.percent}%</div>
              </div>
              <div>
                <div className="text-xs text-[#D4D4D8]">최종 통독률</div>
                <div className="text-[22px] font-black text-[#FFB366]">{displayGroup.finalPercent == null ? '···' : displayGroup.finalPercent.toFixed(1) + '%'}</div>
              </div>
            </div>
          </div>
        ) : (
          <span>
            <span style={{ fontSize: '17px' }} className="font-bold text-[#D4D4D8]">{displayGroup.groupId}조</span>
            <span style={{ fontSize: '17px' }} className="text-[#52525B]"> · </span>
            <span style={{ fontSize: '22px' }} className="font-black text-[#E67E22]">{displayGroup.percent}%</span>
          </span>
        ))}
      </div>
      {isAdmin && tappedGroupId && (
        <div className="text-center text-[15px] text-[#52525B] mt-1">
          한 번 더 탭하면 {tappedGroupId}조로 이동합니다
        </div>
      )}
    </div>
  );
}

function AdminRanking() {
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState('전체');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const load = async () => {
    if (loading) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/tongdok?ranking=true' + '&admin=' + encodeURIComponent(ADMIN_KEY), { cache: 'no-store' });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || '순위 조회 실패');
      setData(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };
  return (
    <section className="bg-[#121215] border border-[#1F1F23] rounded-2xl p-4 md:p-6 mb-6">
      <button type="button" onClick={() => { setOpen(!open); if (!open && !data) load(); }} aria-expanded={open}
        className="w-full text-left font-bold text-[#FFB366]">
        🏆 94개조 통독 순위 {open ? '▴' : '▾'}
      </button>
      {open && (
        <div className="mt-4">
          <div className="flex justify-end mb-4">
            <button type="button" onClick={load} disabled={loading} className="bg-[#E67E22] text-white rounded-lg px-4 py-2 text-sm font-bold disabled:opacity-50">
              {loading ? '조회 중…' : '새로 조회'}
            </button>
          </div>
          {error && <p role="alert" className="text-sm text-red-400 mb-3">{error}</p>}
          {data && (
            <>
              <div className="flex gap-1 flex-wrap mb-3">
                {['전체', ...MONTH_ORDER].map(m => (
                  <button key={m} onClick={() => setPeriod(m)} className={'flex-1 rounded-lg px-2 py-2 text-xs font-bold ' + (period === m ? 'bg-[#E67E22] text-white' : 'bg-[#27272A] text-[#A1A1AA]')}>
                    {m}
                  </button>
                ))}
              </div>
              <h2 className="text-lg font-bold text-[#F3F4F6] mb-1">{period === '전체' ? '150일 대장정 누적 순위' : period + ' 통독 순위'}</h2>
              <p className="text-xs text-[#A1A1AA] mb-3">집계: {new Date(data.updatedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} · 현재 명단 기준 · 최대 3분 캐시</p>
              {period === '전체' && <p className="text-xs text-[#FFB366] mb-3">총 129통독일 기준</p>}
              <div className="overflow-auto max-h-[65vh]">
                <table className="w-full text-sm text-center tabular-nums">
                  <thead className="sticky top-0 bg-[#18181C] text-[#A1A1AA]">
                    <tr>{['순위', '조', '인원', '통독률'].map(t => <th key={t} className="p-2">{t}</th>)}</tr>
                  </thead>
                  <tbody>
                    {data.rankings[period].map(g => (
                      <tr key={g.groupId} className="border-b border-[#27272A]">
                        <td className="p-2">{g.rank ?? '—'}</td>
                        <td className="p-2">{g.groupId}조</td>
                        <td className="p-2">{g.people}명</td>
                        <td className={'p-2 font-bold ' + (g.percent === '100.0' ? 'text-[#FFD700]' : 'text-[#E67E22]')}>{g.percent === null ? '—' : g.percent + '%'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-xs text-[#71717A]">동률은 공동 순위 · 반올림 전 진도율로 정렬 · 명단이 없는 조는 순위 제외</p>
            </>
          )}
        </div>
      )}
    </section>
  );
}


// 완독자 명단을 외부 패키지 없이 실제 XLSX(OOXML + ZIP)로 생성한다.
function buildCompletionXlsx(data) {
  const encoder = new TextEncoder();
  const xml = value => String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  const textCell = (ref, value, style = 0) => `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  const people = data.groups.flatMap(g => g.names.map(name => ({ groupId: g.groupId, name })));
  const rows = [`<row r="1">${textCell('A1', '조 번호', 1)}${textCell('B1', '이름', 1)}${textCell('C1', '최종 통독률', 1)}</row>`];
  people.forEach((person, i) => {
    const r = i + 2;
    rows.push(`<row r="${r}">${textCell('A' + r, person.groupId)}${textCell('B' + r, person.name)}<c r="C${r}" s="2"><v>1</v></c></row>`);
  });
  const last = people.length + 1;
  const summary = last + 2;
  rows.push(`<row r="${summary}">${textCell('A' + summary, '총 완독자', 1)}<c r="B${summary}"><v>${people.length}</v></c></row>`);
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const files = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="완독자 명단" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<styleSheet xmlns="${main}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><dimension ref="A1:C${summary}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><cols><col min="1" max="1" width="14" customWidth="1"/><col min="2" max="2" width="24" customWidth="1"/><col min="3" max="3" width="18" customWidth="1"/></cols><sheetData>${rows.join('')}</sheetData>${people.length ? `<autoFilter ref="A1:C${last}"/>` : ''}</worksheet>`
  };
  // ZIP 저장 방식(무압축): UTF-8 XML, CRC32, 로컬/중앙 디렉터리.
  const crc32 = bytes => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const local = [], central = [];
  let offset = 0, centralSize = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = encoder.encode(path);
    const bytes = encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + content);
    const crc = crc32(bytes);
    const header = new Uint8Array(30 + name.length);
    const h = new DataView(header.buffer);
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true);
    h.setUint16(6, 0x0800, true); h.setUint16(12, 33, true);
    h.setUint32(14, crc, true); h.setUint32(18, bytes.length, true); h.setUint32(22, bytes.length, true);
    h.setUint16(26, name.length, true); header.set(name, 30);
    const directory = new Uint8Array(46 + name.length);
    const d = new DataView(directory.buffer);
    d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true);
    d.setUint16(8, 0x0800, true); d.setUint16(14, 33, true);
    d.setUint32(16, crc, true); d.setUint32(20, bytes.length, true); d.setUint32(24, bytes.length, true);
    d.setUint16(28, name.length, true); d.setUint32(42, offset, true); directory.set(name, 46);
    local.push(header, bytes); central.push(directory);
    offset += header.length + bytes.length; centralSize += directory.length;
  }
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, central.length, true); e.setUint16(10, central.length, true);
  e.setUint32(12, centralSize, true); e.setUint32(16, offset, true);
  return new Blob([...local, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function downloadCompletionXlsx(data) {
  const url = URL.createObjectURL(buildCompletionXlsx(data));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'BBF3_100%_완독자_명단.xlsx';
  document.body.appendChild(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

function AdminCompletion() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = async () => {
    if (loading) return;
    setLoading(true);
    setError('');
    setData(null);
    try {
      const res = await fetch('/api/tongdok?completion=true&admin=' + encodeURIComponent(ADMIN_KEY), { cache: 'no-store' });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || '완독자 조회 실패');
      setData(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="bg-[#121215] border border-[#1F1F23] rounded-2xl p-4 md:p-6 mb-6">
      <button type="button" onClick={() => { setOpen(!open); if (!open && !data) load(); }} aria-expanded={open} className="w-full text-left font-bold text-[#FFB366]">
        ✓ 100% 완독자 명단 {open ? '▴' : '▾'}
      </button>
      {open && (
        <div className="mt-4">
          <div className="flex flex-wrap justify-end gap-2 mb-4">
            <button type="button" onClick={() => {
              try { downloadCompletionXlsx(data); }
              catch (err) { setError('엑셀 다운로드 실패: ' + err.message); }
            }} disabled={loading || !data || data.total === 0} className="bg-[#217346] text-white rounded-lg px-4 py-2 text-sm font-bold disabled:opacity-50">
              엑셀 다운로드
            </button>
            <button type="button" onClick={load} disabled={loading} className="bg-[#E67E22] text-white rounded-lg px-4 py-2 text-sm font-bold disabled:opacity-50">
              {loading ? '조회 중…' : '새로 조회'}
            </button>
          </div>
          {error && <p role="alert" className="text-sm text-red-400 mb-3">{error}</p>}
          {data && (
            <>
              <h2 className="text-lg font-bold text-[#F3F4F6] mb-1">총 {data.total}명 · {data.groups.length}개조</h2>
              <p className="text-xs text-[#A1A1AA] mb-3">{data.readingDays}통독일 모두 체크 · 현재 명단 기준 · 완독자 없는 조 제외</p>
              <p className="text-xs text-[#71717A] mb-3">집계: {new Date(data.updatedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}</p>
              {data.total === 0 ? <p className="text-sm text-[#A1A1AA]">완독자가 없습니다.</p> : (
                <div className="overflow-auto max-h-[65vh]">
                  <table className="w-full text-sm text-left">
                    <thead className="sticky top-0 bg-[#18181C] text-[#A1A1AA]">
                      <tr><th className="p-2 whitespace-nowrap">조</th><th className="p-2 whitespace-nowrap">인원</th><th className="p-2">완독자</th></tr>
                    </thead>
                    <tbody>
                      {data.groups.map(g => (
                        <tr key={g.groupId} className="border-b border-[#27272A] align-top">
                          <td className="p-2 font-bold whitespace-nowrap text-[#FFB366]">{g.groupId}조</td>
                          <td className="p-2 whitespace-nowrap">{g.names.length}명</td>
                          <td className="p-2 leading-relaxed break-words">{g.names.join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

export default function GroupDashboard() {
  const router = useRouter();
  const { id: queryId } = router.query;

  // ── 명단표: 헤더/본문 가로 스크롤 동기화용 ref (반드시 컴포넌트 내부에 있어야 Hook 규칙 준수) ──
  const headerScrollRef = useRef(null);
  const bodyScrollRef = useRef(null);
  // 마지막 focus 재조회 시각. Hook 규칙상 반드시 컴포넌트 함수 안에 있어야 한다(정본 §6).
  const lastFocusFetchRef = useRef(0);
  const handleBodyScroll = () => {
    if (headerScrollRef.current && bodyScrollRef.current) {
      headerScrollRef.current.scrollLeft = bodyScrollRef.current.scrollLeft;
    }
    setReadingTip(null); // 가로 스크롤 시 툴팁 위치가 어긋나므로 닫음
  };
  const NAME_COL_WIDTH = 88; // 한글 4글자 + 좌우 패딩에 딱 맞는 폭
  const DAY_COL_WIDTH = 48;
  const FINAL_COL_WIDTH = 76;

  const [activeTab, setActiveTab] = useState('우리 조 작품');
  const [currentMonth, setCurrentMonth] = useState('7월');
  const [openMonths, setOpenMonths] = useState([MONTH_ORDER[0]]); // mount 후 오늘 날짜로 확정 (§4.8)
  const [selectedGroupToggle, setSelectedGroupToggle] = useState('');
  
  const [memberInput, setMemberInput] = useState('');
  const [members, setMembers] = useState([]);
  const [logs, setLogs] = useState([]);
  const [loadedGroupId, setLoadedGroupId] = useState(null);
  const [allGroupsLogsCount, setAllGroupsLogsCount] = useState(0);
  const [totalPeople, setTotalPeople] = useState(0); // 현재 등록 인원(분모). 이탈하면 자동으로 줄어듦
  // 전 조 진행률 { '2026-08': [{groupId, percent}] }. 모자이크와 타 조 갤러리 순회가 공용으로 쓴다.
  // 월별로 클라이언트에도 캐시 → 탭을 왕복해도 재요청이 나가지 않음.
  const [groupPercents, setGroupPercents] = useState({});
  // 현재 들고 있는 전체 집계가 '어느 탭·월'의 것인지. 이게 없으면 탭/월을 바꾼 직후
  // 이전 달 숫자로 마스크가 먼저 그려져 그림이 번쩍 밝아졌다가 어두워진다.
  const [globalKey, setGlobalKey] = useState(null);
  // 현재 명화의 로딩 완료 여부. 그림과 밝아진 부위가 동시에 나타나게 하는 데 쓴다.
  const [loadedSrc, setLoadedSrc] = useState(null);
  // 운영자 모드. 반드시 false로 시작해 mount effect에서만 켠다 —
  // useState 초기값에서 window.location을 읽으면 서버 렌더와 어긋나 hydration 불일치가 난다.
  const [isAdmin, setIsAdmin] = useState(false);
  // 이 조가 체크판 잠금 조인가 (서버 GET 응답의 checkLock). 본인 조 데이터일 때만 갱신.
  const [checkLock, setCheckLock] = useState(false);
  // 서버 확인 전에도 읽기 전용으로 시작한다.
  const [checkingSuspended, setCheckingSuspended] = useState(true);
  // 인증된 조장 PIN. null이면 미인증. localStorage에서 mount 후에 읽는다(hydration 불일치 방지).
  const [leaderPin, setLeaderPin] = useState(null);

  // ── 통독 범위 툴팁: { i, x, y, text, pinned } ──
  // PC: 호버로 표시/이탈로 숨김. 모바일: 탭하면 고정(pinned), 같은 날짜 다시 탭하면 닫힘.
  const [readingTip, setReadingTip] = useState(null);

  const groupId = queryId; 

  // 현재 탭·월에 맞는 global 조회용 월 파라미터 (150일 대장정이면 null → 전체 집계)
  const currentMonthParam = () =>
    activeTab === '150일 대장정' ? null : '2026-' + currentMonth.replace('월', '').padStart(2, '0');

  // 운영자 모드 판정 (mount 1회). 지금 주소에 ?admin=<KEY>가 있으면 운영자, 없으면 아니다.
  // 저장하지 않으므로 /group/59 같은 평범한 주소에서는 구조적으로 운영자가 될 수 없다.
  // 운영자 링크는 '이달의 명화 전시관' 탭으로 시작한다 — 이 링크의 목적이 모자이크 순회이기 때문.
  // (useState 초기값이 아니라 여기서 setState 하는 이유: 정적 프리렌더 HTML과 어긋나면
  //  hydration 불일치가 난다. currentMonth를 mount effect로 넣는 것과 같은 이유.)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('admin') !== ADMIN_KEY) return; // 일반 사용자: isAdmin=false, 탭 기본값 그대로
    setIsAdmin(true);
    // 북마크(?admin=만) → 전시관에서 시작. 타일 이동(&tab=group) → 그 조 체크판에서 시작.
    // 이 분기가 없으면 타일을 눌러도 도착지가 또 전시관이라 '이동이 안 된다'로 보인다.
    if (params.get('tab') !== 'group') setActiveTab('이달의 명화 전시관');
  }, []);

  // 진입 시 현재 달로 이동. useState 초기값이 아니라 mount 후 1회 setState로 처리한다
  // — 초기값으로 넣으면 빌드 시점 달이 HTML에 구워져 hydration 불일치가 난다.
  // 이 시점엔 아직 router.query가 비어 groupId가 없으므로 불필요한 7월 집계 요청도 나가지 않는다.
  useEffect(() => {
    const open = getOpenMonths();
    setOpenMonths(open);
    setCurrentMonth(getDefaultMonth(open));
  }, []);

  // 조 번호가 정해지면 우리 조 데이터 로드
  useEffect(() => {
    if (groupId) {
      setSelectedGroupToggle(groupId);
      fetchData(groupId);
    }
  }, [groupId]);

  // 저장된 조장 PIN 복원. 조 번호가 바뀌면 다시 읽는다(다른 조로 새지 않음).
  useEffect(() => {
    if (!groupId) return;
    try {
      const raw = localStorage.getItem(PIN_STORE_KEY(groupId));
      if (!raw) { setLeaderPin(null); return; }
      const saved = JSON.parse(raw);
      if (!saved || !saved.pin || (saved.exp && Date.now() > saved.exp)) {
        localStorage.removeItem(PIN_STORE_KEY(groupId));
        setLeaderPin(null);
        return;
      }
      setLeaderPin(saved.pin);
    } catch (e) {
      setLeaderPin(null);
    }
  }, [groupId]);

  // 최초 로드 + 탭 전환 + 월 전환 시, 전체 진도율을 해당 월 기준으로 다시 집계
  useEffect(() => {
    if (groupId) fetchGlobalProgress(currentMonthParam());
  }, [groupId, activeTab, currentMonth]);

  // 전 조 집계는 실제로 필요할 때만 받는다.
  // 본인 조 체크판만 보는 기본 상태(대다수 사용자)에서는 요청이 0회다.
  useEffect(() => {
    if (!groupId) return;
    const monthParam = '2026-' + currentMonth.replace('월', '').padStart(2, '0');
    const needMosaic = activeTab === '이달의 명화 전시관';
    const needTour = activeTab === '우리 조 작품' && String(selectedGroupToggle) !== String(groupId);
    if (needMosaic || needTour) fetchGroupPercents(monthParam);
  }, [groupId, activeTab, currentMonth, selectedGroupToggle]);

  // 월·탭이 바뀌면 열려있던 통독 범위 툴팁을 닫음 (날짜가 달라져 내용이 어긋나므로)
  useEffect(() => {
    setReadingTip(null);
  }, [currentMonth, activeTab]);

  // 창으로 돌아올 때(그새 다른 조가 체크했을 수 있으니) 최신화
  useEffect(() => {
    const onFocus = () => {
      if (!groupId) return;
      const now = Date.now();
      if (now - lastFocusFetchRef.current < FOCUS_REFETCH_COOLDOWN_MS) return;
      lastFocusFetchRef.current = now;
      fetchGlobalProgress(currentMonthParam());
      fetchData(groupId);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [groupId, activeTab, currentMonth]);

  // 현재 월의 세 자리(우리 조·전시관·모자이크)만 프리로드한다.
  // 전 월치를 한 번에 받으면 방문 1회당 public/ 명화가 통째로 전송되어
  // Vercel Fast Data Transfer(무료 100GB/30일)를 소진시킨다.
  // 월을 바꾸면 이 effect가 다시 돌아 그 달 것만 받으므로 탭 전환 즉시성은 유지된다.
  useEffect(() => {
    const srcs = new Set([
      getArtwork('우리 조 작품', currentMonth),
      getArtwork('이달의 명화 전시관', currentMonth),
      getMosaicArtwork(currentMonth),
    ]);
    if (activeTab === '150일 대장정') srcs.add(ARTWORKS['150일']);
    srcs.forEach((src) => {
      if (!src) return;
      const img = new Image();
      img.src = src;
    });
  }, [currentMonth, activeTab]);

  // 현재 걸 그림이 실제로 디코딩까지 끝났는지 추적. onLoad 대신 별도 Image를 쓰는 이유는
  // 캐시된 이미지에서 load 이벤트가 핸들러 부착 전에 끝나버리는 경우를 피하기 위함.
  // ⚠️ cleanup 필수: 탭·월이 바뀌면 이전 effect가 띄운 이미지의 onload가 나중에 도착해
  //    loadedSrc를 '이전 그림'으로 되돌려 놓는다. 그러면 loadedSrc !== artworkSrc가 되어
  //    revealReady가 영영 false → 그림이 어두운 채로 멈춘다(새로고침해야 보이던 증상).
  //    mount 직후 getDefaultMonth()가 월을 한 번 바꾸므로 첫 진입에서 반드시 재현된다.
  useEffect(() => {
    const src = getArtwork(activeTab, currentMonth);
    if (!src) return;
    let cancelled = false;
    const img = new Image();
    const done = () => { if (!cancelled) setLoadedSrc(src); };
    const viaOnload = () => { img.onload = done; if (img.complete) done(); };
    img.src = src;
    // decode()까지 기다려야 '로드됨'과 '화면에 그릴 수 있음' 사이의 한 프레임 틈이 없다
    if (typeof img.decode === 'function') img.decode().then(done, viaOnload);
    else viaOnload();
    return () => { cancelled = true; };
  }, [activeTab, currentMonth]);

  const fetchData = async (targetGroupId) => {
    if (!targetGroupId) return;
    const res = await fetch(`/api/tongdok?groupId=${targetGroupId}&_cb=${Date.now()}`);
    if (res.ok) {
      const result = await res.json();
      // 명단 순서를 고정하고, 상태를 업데이트합니다.
      setMembers([...result.members]); 
      setLogs(result.logs || []);
      setLoadedGroupId(String(targetGroupId));
      // 우리 조 데이터일 때만, 입력창이 비어 있으면 현재 명단으로 채워줌
      // → PIN 등록·조원 한 명 추가 등에 전체 재입력이 필요 없어짐.
      //   (타 조 갤러리 순회 데이터로는 절대 채우지 않음 / 입력 중인 내용은 덮어쓰지 않음)
      if (String(targetGroupId) === String(groupId)) {
        setCheckLock(result.checkLock === true); // 잠금 여부는 우리 조 것만 신뢰
        setCheckingSuspended(result.checkingSuspended !== false);
        const currentNames = result.members.map(m => m.name).join(', ');
        setMemberInput(prev => (prev.trim() === '' ? currentNames : prev));
      }
    }
  };

  // 94개 조 진행률 집계. 이미 받은 달이면 요청하지 않는다.
  const fetchGroupPercents = async (monthParam) => {
    if (!monthParam || groupPercents[monthParam]) return;
    const res = await fetch(`/api/tongdok?allGroups=true&month=${monthParam}&_cb=${Date.now()}`);
    if (!res.ok) return;
    const data = await res.json();
    setGroupPercents((prev) => ({ ...prev, [monthParam]: data.groups || [] }));
  };

  // 월 파라미터를 받아 해당 월(또는 150일 전체) 전 조 집계 + 현재 등록 인원을 함께 받아옴
  const fetchGlobalProgress = async (month) => {
    const q = month ? `&month=${month}` : '';
    const res = await fetch(`/api/tongdok?global=true${q}&_cb=${Date.now()}`);
    const result = await res.json();
    setAllGroupsLogsCount(result.globalCount || 0);
    setTotalPeople(result.totalPeople || 0);
    setGlobalKey(month || '__ALL__'); // 이 숫자가 어느 탭·월의 것인지 표시
  };

  // 조장 인증: PIN을 서버에 검증만 시키고(DB 변경 없음) 통과하면 브라우저에 저장한다.
  const handleUnlockCheckboard = async () => {
    const input = window.prompt('조장 PIN을 입력하세요.\n※ 명단 저장에 쓰는 PIN과 같습니다.');
    if (input === null) return;
    const pin = input.trim();
    if (pin.length < 4) {
      alert('PIN은 4자리 이상이어야 합니다.');
      return;
    }
    const res = await fetch(`/api/tongdok?groupId=${groupId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'unlock', pin })
    });
    if (!res.ok) {
      alert('PIN이 일치하지 않습니다. 조장님께 문의해 주세요.');
      return;
    }
    saveLeaderPin(pin);
    alert('조장 모드가 켜졌습니다. 이제 체크할 수 있어요.');
  };

  const saveLeaderPin = (pin) => {
    try {
      localStorage.setItem(PIN_STORE_KEY(groupId), JSON.stringify({ pin, exp: PIN_SESSION_EXPIRES_AT }));
    } catch (e) { /* 저장 실패해도 이번 세션에서는 동작 */ }
    setLeaderPin(pin);
  };

  const clearLeaderPin = () => {
    try { localStorage.removeItem(PIN_STORE_KEY(groupId)); } catch (e) {}
    setLeaderPin(null);
  };

  const handleRegisterMembers = async () => {
    // 조 번호(groupId)가 비어있거나 인식이 안 되었으면 즉시 중단합니다.
    if (!groupId) {
      alert("조 번호(ID)를 주소창에서 아직 읽어오지 못했습니다. 잠시 후 다시 시도해 주세요.");
      return;
    }
    
    if (!memberInput.trim()) return;
    if (!confirm(`${groupId}조 명단을 변경하시겠습니까? 기존 기록은 이름이 일치하면 유지됩니다.`)) return;

    // ── 조장 PIN: 이 조의 첫 저장이면 지금 입력한 PIN이 등록되고, 이후엔 일치해야만 저장됨 ──
    // 이미 조장 모드로 인증돼 있으면 다시 묻지 않는다 (체크판 잠금과 같은 PIN이므로).
    let pin = leaderPin;
    if (!pin) {
      const input = window.prompt('조장 PIN을 입력하세요 (4자리 이상).\n※ 이 조의 첫 저장이라면 지금 입력한 PIN이 조장 PIN으로 등록됩니다. 조장님만 알고 계세요!');
      if (input === null) return; // 취소
      pin = input.trim();
      if (pin.length < 4) {
        alert('PIN은 4자리 이상이어야 합니다.');
        return;
      }
    }
    
    const nameList = memberInput.split(',').map(n => n.trim()).filter(n => n !== '');
    
    const response = await fetch(`/api/tongdok?groupId=${groupId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'register', names: nameList, pin })
    });

    if (response.ok) {
      saveLeaderPin(pin); // 저장에 성공한 PIN = 이 조의 유효한 조장 PIN
      alert('명단이 성공적으로 저장되었습니다!');
      await fetchData(groupId);
      await fetchGlobalProgress(currentMonthParam());
    } else {
      const errData = await response.json();
      alert(`명단 저장 실패: ${errData.error || '알 수 없는 오류'}`);
    }
  };

  const handleCheckboxToggle = async (memberName, dateStr, isChecked) => {
    if (!groupId || checkingSuspended) return;

    try {
      const response = await fetch(`/api/tongdok?groupId=${groupId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          action: isChecked ? 'check' : 'uncheck', 
          name: memberName, 
          date: dateStr,
          pin: leaderPin || undefined   // 잠금 조가 아니면 서버가 무시한다
        })
      });

      if (response.ok) {
        await fetchData(groupId);
        await fetchGlobalProgress(currentMonthParam());
      } else if (response.status === 409) {
        const result = await response.json();
        if (result.checkingSuspended) setCheckingSuspended(true);
        alert(result.error || '성경통독 체크가 중단되었습니다.');
        await fetchData(groupId);
      } else if (response.status === 403) {
        // 잠금 조인데 PIN이 없거나 틀림(조장이 PIN을 바꿨을 수도 있다) → 세션 폐기 후 재인증 유도.
        clearLeaderPin();
        setCheckLock(true);
        alert('이 조는 조장만 체크할 수 있습니다. 페이지 맨 위의 [🔒 조장 인증]을 눌러 PIN을 입력해 주세요.');
        await fetchData(groupId); // 눌린 체크박스를 서버 상태로 되돌림
      } else {
        alert("저장에 실패했습니다.");
      }
    } catch (err) {
      console.error("체크박스 통신 오류:", err);
    }
  };

  // 타 조는 진행률 숫자만 allGroups 집계에서 꺼내 쓴다.
  // (타 조 실명·개인별 체크 현황 노출 차단 + 조를 넘길 때마다 나가던 DB 쿼리 2회 제거)
  const handleGroupToggleChange = (e) => {
    setSelectedGroupToggle(e.target.value);
  };

  // ── 비활성 판정: '오늘 날짜'가 아니라 '조가 실제 도달한 지점(중앙값)' 기준 ──
  const todayGlobal = getTodayGlobalIndex(); // 헤더의 '미래 날짜' 판정용(달력 기준)
  // ※ 다 같이 늦은 조는 아무도 이탈 처리되지 않고(→ 진도율 0% 붕괴 방지),
  //   일부만 뒤처지면 그 사람만 분모에서 빠져 남은 인원이 100% 달성 가능.
  //   중앙값이라 빠른 1~2명 때문에 나머지가 통째로 이탈 처리되는 일도 없음.
  //   ※ 2026-08-07부터 진도율·모자이크는 isInactive를 쓰지 않는다(분모 = 현재 명단 전체).
  //     계산은 주석 처리된 흐림/💤/하단정렬 복원용으로만 남아 있다.
  const _latestByMember = members.map(m => {
    const ml = logs.filter(l => l.member_name === m.name);
    return ml.length > 0 ? Math.max(...ml.map(l => toGlobalIndex(l.check_date))) : 0;
  });
  const _read = _latestByMember.filter(g => g > 0).sort((a, b) => a - b);
  const groupFrontier = _read.length ? _read[Math.floor((_read.length - 1) / 2)] : 0; // 조 중앙 도달 일차

  const processedMembers = members.map((m, i) => {
    const latestGlobal = _latestByMember[i];
    let isInactive = false;
    if (latestGlobal > 0) {
      const missed = Math.max(groupFrontier - latestGlobal, 0); // 조 중앙값 대비 뒤처진 일차 수
      if (missed >= 5) isInactive = true;
    } else {
      isInactive = true; // 로그가 아예 없으면 비활성
    }
    return { ...m, isInactive };
  });
  // [비활성 하단 정렬 — 임시 비활성화. 되살리려면 위 `});`를 지우고 아래 주석을 해제]
  // }).sort((a, b) => a.isInactive - b.isInactive);

  const targetDays = TOTAL_DAYS_BY_MONTH[currentMonth] || 30;
  const monthString = currentMonth.replace('월', '').padStart(2, '0');

  // ── 진도율 모집단 = 현재 명단 전체 ─────────────────────
  // 7월 이후 중도탈락자를 DB에서 정리했으므로, 뒤처진 사람을 분모에서 빼지 않는다.
  // 활성 멤버 분모를 쓰면 뒤처진 인원이 통째로 빠져 실제로는 100%가 아닌 조가 100%로 보였다.
  // 분자·분모 모두 rosterNames 기준 → §4.4 동일 모집단 불변식 유지 + 일차별 헤더 %와 분모 일치.
  const rosterNames = new Set(members.map(m => m.name)); // 유령 로그 배제(현재 명단만)
  const rosterCount = members.length;
  const groupTargetGoal = rosterCount * targetDays;

  // 11월 화면에서만 최종 통독률 표시. 기존 월별 진도율 계산에는 영향 없음.
  const showFinalPercent = currentMonth === '11월';
  const showGroupFinal = showFinalPercent && activeTab === '우리 조 작품';
  const finalReadingCounts = showGroupFinal ? getFinalReadingCounts(members, logs) : new Map();
  const groupFinalChecked = Array.from(finalReadingCounts.values()).reduce((sum, count) => sum + count, 0);
  const ownFinalPercent = getFinalPercent(groupFinalChecked, rosterCount * TOTAL_150_DAYS);
  const finalTableWidth = NAME_COL_WIDTH + (showFinalPercent ? FINAL_COL_WIDTH : 0) + targetDays * DAY_COL_WIDTH;

  const groupCurrentChecked = logs.filter(
    l => rosterNames.has(l.member_name) && l.check_date.includes('-' + monthString + '-')
  ).length;

  // ── 일차별 헤더 %: 그날을 '현재 명단 전체' 중 몇 %가 체크했는지 ──
  // ※ 분모 = 현재 명단 전체(rosterCount). 화면에 보이는 체크 수와 % 숫자가 정확히 일치한다.
  //   - 전원 체크 → 100%✓ (full=true, '완전체')
  //   - 한두 명 빠져도 90% 이상이면 점등(LIT_THRESHOLD) → 뒤처진 인원이 축하를 막지 않음
  //   - 반올림이 100으로 튀어 '가짜 100%'가 되는 것 방지: 진짜 전원(full)일 때만 100 표기
  //   (누적 진도율 §4.4·모자이크도 이제 같은 분모를 쓴다 — 헤더가 전부 100%면 진도율도 100%)
  // rosterNames / rosterCount는 위 진도율 블록에서 이미 선언됨 (같은 분모를 공유한다)
  const dailyCounts = {};
  logs.forEach(l => {
    if (!rosterNames.has(l.member_name)) return;
    if (!l.check_date.includes('-' + monthString + '-')) return;
    dailyCounts[l.check_date] = (dailyCounts[l.check_date] || 0) + 1;
  });
  const getDayInfo = (dateStr) => {
    if (rosterCount === 0) return { pct: 0, full: false };
    const checked = dailyCounts[dateStr] || 0;
    const full = checked >= rosterCount;                                  // 전원 체크한 날만 진짜 100%
    const pct = full ? 100 : Math.min(Math.round((checked / rosterCount) * 100), 99);
    return { pct, full };
  };

  // 주간 구분선용: [i] = (i+1)일차의 실제 달력 날짜
  const readingDates = getReadingDates(currentMonth);

  // ── 통독 범위 툴팁 핸들러 ──────────────────────────────
  // 위치는 position:fixed 기준(뷰포트 좌표)이라 sticky 헤더의 overflow 클리핑에 안 잘림.
  const buildReadingTip = (e, i) => {
    const d = readingDates[i];
    if (!d) return null;
    const passage = READING_PLAN[(d.getMonth() + 1) + '-' + d.getDate()];
    if (!passage) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    const half = 110; // 툴팁 절반 폭 추정치 — 화면 가장자리 밖으로 안 나가게 클램프
    const x = Math.min(Math.max(rect.left + rect.width / 2, half), window.innerWidth - half);
    return { i, x, y: rect.bottom, text: (d.getMonth() + 1) + '/' + d.getDate() + ' · ' + passage };
  };
  const handleTipEnter = (e, i) => {
    const tip = buildReadingTip(e, i);
    if (tip) setReadingTip({ ...tip, pinned: false });
  };
  const handleTipLeave = () => {
    setReadingTip(prev => (prev && prev.pinned ? prev : null));
  };
  // 모바일: 첫 탭 = mouseenter+click이 같이 발생 → click이 pinned로 승격(계속 표시).
  //         같은 날짜 두 번째 탭 = click만 발생 → pinned 상태면 닫음.
  const handleTipClick = (e, i) => {
    const tip = buildReadingTip(e, i);
    setReadingTip(prev => {
      if (prev && prev.i === i && prev.pinned) return null;
      return tip ? { ...tip, pinned: true } : null;
    });
  };
  // ─────────────────────────────────────────────────────

  const isOwnGroupView = String(selectedGroupToggle) === String(groupId);
  const monthParamForPercents = '2026-' + monthString;
  const selectedFinalPercent = isOwnGroupView
    ? (loadedGroupId === String(groupId) ? ownFinalPercent : null)
    : (groupPercents[monthParamForPercents] || []).find(g => String(g.groupId) === String(selectedGroupToggle))?.finalPercent;

  // ── 리빌 동기화 ────────────────────────────────────────
  // 지금 화면의 탭·월에 해당하는 숫자가 실제로 도착했는지 판정한다.
  // 도착 전에는 진도율을 0으로 취급 → 그림은 어두운 채로 대기하다가 데이터가 오면 한 번에 드러난다.
  // (이 판정이 없으면 직전 탭·월의 숫자가 새 분모에 들어가 그림이 번쩍 밝아졌다 어두워진다)
  const wantGlobalKey = activeTab === '150일 대장정' ? '__ALL__' : monthParamForPercents;
  const globalReady = globalKey === wantGlobalKey;
  const tourReady = isOwnGroupView || Boolean(groupPercents[monthParamForPercents]);
  const progressReady = activeTab === '우리 조 작품' ? tourReady : globalReady;

  let progressPercent = 0;
  if (activeTab === '우리 조 작품') {
    if (isOwnGroupView) {
      // 본인 조: 체크하는 즉시 %가 움직여야 하므로 실시간 계산 유지 (3분 캐시 사용 금지)
      progressPercent = groupTargetGoal > 0 ? ((groupCurrentChecked / groupTargetGoal) * 100) : 0;
    } else {
      // 타 조: 서버가 §4.4와 동일한 로직으로 계산해 3분 캐싱해 둔 값을 그대로 사용
      const row = (groupPercents[monthParamForPercents] || []).find(
        (g) => String(g.groupId) === String(selectedGroupToggle)
      );
      progressPercent = row ? row.percent : 0;
    }
  } else if (activeTab === '이달의 명화 전시관') {
    // 분모 = 현재 등록 인원 × 그달 일수. 해당 월 집계가 도착하기 전에는 0(어두움)으로 대기
    const goal = totalPeople * targetDays;
    progressPercent = globalReady && goal > 0 ? (allGroupsLogsCount / goal) * 100 : 0;
  } else {
    // 150일 대장정: 분모 = 현재 등록 인원 × 150일치
    const goal = totalPeople * TOTAL_150_DAYS;
    progressPercent = globalReady && goal > 0 ? (allGroupsLogsCount / goal) * 100 : 0;
  }
  progressPercent = Math.min(Number(progressPercent), 100).toFixed(1);
  const isComplete = activeTab === '우리 조 작품' && Number(progressPercent) >= 100;
  const getMaskStyle = (percent) => {
    if (Number(percent) === 0) return { WebkitMaskImage: 'none', maskImage: 'none', opacity: 0 };
    let maskValue = '';

    if (activeTab === '150일 대장정') {
      // 중앙 아래(50% 68%)에서 진행률만큼 작게 시작 → 서서히 커짐
      const core = Number(percent);   // 완전 밝은 반경 (진행률 1:1)
      const edge = core + 5;          // 페이드 폭 (작을수록 시작 빛이 더 작음)
      maskValue = 'radial-gradient(circle at 50% 68%, rgba(0,0,0,1) ' + core + '%, rgba(0,0,0,0) ' + edge + '%)';
    } else {
      switch(currentMonth) {
        case '7월': {
          // 맞닿은 손끝 사이(38% 47%)에서 아주 작게 시작 → 진행률만큼 선형으로 커짐
          // (아담 손=35%, 하나님 손=41% 사이 정중앙 38%: 두 손끝이 맞닿는 지점)
          const jCore = Math.pow(Number(percent) / 100, 1.4) * 100;
          const jEdge = jCore + 5;          // 페이드 폭 (작을수록 시작 원이 더 조여짐)
          maskValue = 'radial-gradient(circle at 38% 47%, rgba(0,0,0,1) ' + jCore + '%, rgba(0,0,0,0) ' + jEdge + '%)';
          break;
        }
        case '8월': {
          // 자리마다 그림이 달라 리빌 시작점도 다르다.
          //  · 전시관 = 로랭 《시바 여왕의 승선》 → 수평선 위 새벽 해(50% 42%). 원화에 그려진
          //    광원에서 빛이 퍼지는 연출. peak 램프로 초반엔 해가 희미하게 떠오름.
          //  · 우리 조 = 포인터 《시바 여왕의 방문》 → 솔로몬의 상아 왕좌(68% 40%).
          //    화면이 넓고 인물이 빽빽해 성장 곡선은 선형(core = percent) 유지.
          const isExhibit = activeTab === '이달의 명화 전시관';
          const aCenter = isExhibit ? '44% 49%' : '69% 42%';
          const aCore = Number(percent);                 // 완전 밝은 반경 (진행률 1:1)
          const aEdge = aCore + 4;                        // 페이드 폭 (작을수록 시작이 더 작음)
          const peak = isExhibit ? Math.min(1, Number(percent) / 6) : 1; // 6%까진 반투명(희미)
          maskValue = 'radial-gradient(circle at ' + aCenter + ', rgba(0,0,0,' + peak + ') ' + aCore + '%, rgba(0,0,0,0) ' + aEdge + '%)';
          break;
        }
        case '9월': {
          // 자리마다 그림이 다르다.
          //  · 전시관 = 젠틸레스키 《아하수에로 앞의 에스더》 → 에스더의 얼굴(88% 34%)에서 시작.
          //  · 우리 조 = 로세티 《신부》 → 액자가 있어 이 함수가 아니라 getFramedBaseStyle이 처리한다.
          //    (아래 값은 액자 처리를 끄면 쓰이는 폴백이다)
          const isExhibit = activeTab === '이달의 명화 전시관';
          const sCenter = isExhibit ? '88% 34%' : '49% 28%';
          const sCore = Math.pow(Number(percent) / 100, isExhibit ? 1.5 : 1.6) * 100;
          const sEdge = sCore + 4;                        // 페이드 폭
          maskValue = 'radial-gradient(circle at ' + sCenter + ', rgba(0,0,0,1) ' + sCore + '%, rgba(0,0,0,0) ' + sEdge + '%)';
          break;
        }
        case '10월': {
          if (activeTab === '이달의 명화 전시관') {
            // 전시관 = 루벤스 《동방박사의 경배》(프라도 소장본, 위키미디어). 아기 예수(18% 67%)에서
            // 작고 희미하게 시작 → 서서히 커짐. 기존 8월에 쓰던 값을 그대로 옮긴 것이므로
            // 재튜닝 불필요. 좌표는 스크린샷으로 잡은 값이니 그대로 유지할 것.
            const aCore = Number(percent);
            const aEdge = aCore + 4;
            const peak = Math.min(1, Number(percent) / 6);
            maskValue = 'radial-gradient(circle at 18% 67%, rgba(0,0,0,' + peak + ') ' + aCore + '%, rgba(0,0,0,0) ' + aEdge + '%)';
            break;
          }
          // 우리 조 = 라파엘로 《변용》 — 현행 그대로.
          // 밑에서 위로 차오름. 초반 밝은 면적의 진짜 원인은 페이드 폭이라 15 → 3으로 축소.
          const level = Math.pow(Number(percent) / 100, 1.8) * 100; // 차오르는 높이(지수 클수록 느림)
          const band = level + 3; // ★ 이 값이 '0.2%일 때 밝은 면적'을 좌우함
          maskValue = 'linear-gradient(0deg, rgba(0,0,0,1) ' + level + '%, rgba(0,0,0,0) ' + band + '%)';
          break;
        }
        case '11월': {
          // 가장자리부터 진행률만큼 '밝음 경계'가 바깥→안쪽으로 선형 이동 (매일 일정하게 변화)
          const boundary = 100 - Number(percent); // 진행 0→100%, 경계 100→0%
          const soft = 4;                          // 어둠→밝음 전환 폭
          const inner = Math.max(boundary - soft, 0);
          maskValue =
            'radial-gradient(circle at 50% 50%, ' +
            'rgba(0,0,0,0) 0%, ' +
            'rgba(0,0,0,0) ' + inner + '%, ' +
            'rgba(0,0,0,1) ' + boundary + '%, ' +
            'rgba(0,0,0,1) 100%)';
          break;
        }
        default:
          maskValue = 'radial-gradient(circle at 50% 50%, rgba(0,0,0,1) ' + Number(percent) + '%, rgba(0,0,0,0) ' + (Number(percent) + 10) + '%)';
      }
    }
    return { WebkitMaskImage: maskValue, maskImage: maskValue, opacity: 1 };
  };

  // scale-110 확대 + 추가 패딩은 세로로 긴 라파엘로 《변용》 전용으로 잡은 값이다.
  // 전시관 탭의 10월은 이제 가로 그림(동방박사)이라 확대하면 오히려 짤린다 → 일반 대형 취급.
  // 그림 로딩과 숫자 도착이 '둘 다' 끝나야 리빌을 시작한다 → 둘이 동시에 나타남.
  // 어느 하나라도 미완이면 마스크에 0을 넘겨 컬러 레이어를 완전히 숨긴다(어두운 원본만 보임).
  const artworkSrc = getArtwork(activeTab, currentMonth);
  const revealReady = progressReady && loadedSrc === artworkSrc;

  // ── 액자 모드 (9월 우리 조 · 로세티 《신부》) ────────────────────────
  // 이 스캔본은 금박 액자까지 함께 찍혀 있다. 액자는 처음부터 컬러로 두고 그림만 어둡게
  // 시작해야 '전시장에 아직 조명이 안 켜진 작품'처럼 보인다. 그래서 일반 달과 레이어가 뒤집힌다.
  //   일반: 어두운 베이스 위에 컬러를 얹고, 컬러에 마스크를 건다.
  //   액자: 컬러를 아래 깔고, 어두운 베이스를 위에 올려 안쪽만 남긴 뒤 역마스크로 구멍을 뚫는다.
  // 값은 전부 mask-lab.html로 실측했다. 그림을 교체하면 전부 다시 잡아야 한다.
  const FRAMED_ART = {
    // clip-path inset 순서: 위 오른쪽 아래 왼쪽. 명판(THE BELOVED) 때문에 네 변이 다르다.
    inset: 'inset(16.2% 17.5% 16.2% 17.7%)',
    // 액자 띠(바깥 사각형 − 안쪽 사각형)만 남기는 도넛. 바깥 시계 / 안쪽 반시계 → 가운데가 뚫린다.
    donut: 'polygon(0% 0%, 0% 100%, 17.7% 100%, 17.7% 16.2%, 82.5% 16.2%, 82.5% 83.8%, 17.7% 83.8%, 17.7% 100%, 100% 100%, 100% 0%)',
    zoom: 'scale(1.02)',   // 액자 바깥 벽면을 살짝 잘라낸다
    center: '49% 28%',     // 신부의 얼굴
    exp: 1.6,              // 성장 지수. 키울수록 초반이 느리다
    fade: 4,               // 페이드 폭
    // 그라디언트 100%는 '요소 상자'의 먼 모서리다. 액자를 잘라내면 그림은 그보다 안쪽에서
    // 끝나므로 73.8을 곱해야 진도율 100%가 그림 끝과 정확히 맞는다. (100으로 두면 75%에서 포화)
    reach: 73.8,
    dim: 0.52,             // 액자 초기 어둠. 진도율 100%에서 0이 된다
  };
  const isFramedArtwork = activeTab === '우리 조 작품' && currentMonth === '9월';
  const framedPercent = revealReady ? Number(progressPercent) : 0;

  // 액자 모드에서 '어두운 베이스'에 거는 역마스크 — 가운데가 뚫리고 바깥이 막힌다
  const getFramedBaseStyle = (percent) => {
    const p = Number(percent);
    const box = {
      transform: FRAMED_ART.zoom,
      clipPath: FRAMED_ART.inset,
      WebkitClipPath: FRAMED_ART.inset,
    };
    if (p === 0) return { ...box, WebkitMaskImage: 'none', maskImage: 'none' };
    const aCore = Math.pow(p / 100, FRAMED_ART.exp) * FRAMED_ART.reach;
    const aEdge = aCore + FRAMED_ART.fade;
    const m = 'radial-gradient(circle at ' + FRAMED_ART.center + ', rgba(0,0,0,0) ' + aCore + '%, rgba(0,0,0,1) ' + aEdge + '%)';
    return { ...box, WebkitMaskImage: m, maskImage: m };
  };

  const isOctober = activeTab === '우리 조 작품' && currentMonth === '10월';
  const isLargeMonth = activeTab !== '150일 대장정' && !isOctober;

  // ── A/B 분리조 진입 차단 ──────────────────────────────
  // 17·22·26조는 A/B로만 운영되므로, 접미사 없는 맨숫자(?id=17 등)로 들어오면 진입을 막고
  // A/B 중 하나를 고르도록 안내한다. (문자열 그대로 비교 — Number() 강제변환 금지)
  const isBlockedSplitGroup = groupId != null && SPLIT_GROUPS.has(Number(groupId)) && /^\d+$/.test(String(groupId));

  if (isBlockedSplitGroup) {
    return (
      <div className="min-h-screen bg-[#0A0A0C] text-[#E4E4E7] p-4 md:p-8 font-sans antialiased flex items-center justify-center">
        <div className="max-w-md w-full bg-[#121215] rounded-2xl border border-[#1F1F23] shadow-2xl p-8 text-center">
          <div className="text-4xl mb-4">🚧</div>
          <h1 className="text-xl font-black text-[#F3F4F6] mb-3">{groupId}조는 A / B로 나뉘어 있어요</h1>
          <p className="text-sm text-[#A1A1AA] leading-relaxed mb-6">
            인원이 많아 <span className="text-[#E67E22] font-bold">{groupId}A조</span>와 <span className="text-[#E67E22] font-bold">{groupId}B조</span>로 운영됩니다.<br />
            아래에서 본인의 방을 선택해 주세요.
          </p>
          <div className="flex gap-3 justify-center">
            <a href={`/group/${groupId}A`} className="flex-1 bg-[#E67E22] hover:bg-[#D35400] text-white px-5 py-3 rounded-xl text-sm font-bold transition-colors shadow-lg shadow-[#E67E22]/10">
              {groupId}A조로 입장
            </a>
            <a href={`/group/${groupId}B`} className="flex-1 bg-[#E67E22] hover:bg-[#D35400] text-white px-5 py-3 rounded-xl text-sm font-bold transition-colors shadow-lg shadow-[#E67E22]/10">
              {groupId}B조로 입장
            </a>
          </div>
        </div>
      </div>
    );
  }
  // ─────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-[#0A0A0C] text-[#E4E4E7] p-4 md:p-8 font-sans antialiased selection:bg-[#E67E22]/30">
      <div className="max-w-5xl mx-auto">
        
        <header className="text-center mb-10 pt-4">
          <span className="text-xs font-semibold tracking-widest text-[#E67E22] uppercase border border-[#E67E22]/30 px-3 py-1 rounded-full bg-[#E67E22]/5">BLESSING BIBLE FRIENDS</span>
          <h1 className="text-3xl md:text-4xl font-black text-[#F3F4F6] mt-4 tracking-tight">BBF 3기 성경통독 박물관</h1>
          <p className="text-sm text-[#71717A] mt-2 font-medium">{groupId}조 대시보드 — 말씀으로 완성되는 아름다운 명화 갤러리</p>
          {/* 지금 운영자 모드인지 눈으로 보이게 한다. 저장 상태를 추론할 필요가 없어야 한다. */}
          {isAdmin && (
            <div className="mt-3 inline-block text-xs font-bold tracking-widest text-[#FFB366] border border-[#FFB366]/40 bg-[#FFB366]/10 px-3 py-1 rounded-full">
              🔑 운영자 모드 · 모자이크 타일로 타 조 이동 가능
            </div>
          )}
          {/* ── 체크판 잠금: 인증 버튼 ↔ 조장 모드 배지가 '같은 자리'에서 전환된다 ──
              잠금 조에서 미인증이면 버튼, 인증 후엔 배지. 상태를 추론하게 두지 않는다(정본 §4.9).
              잠금 신청을 하지 않은 조는 checkLock=false라 둘 다 렌더되지 않는다. */}
          {!checkingSuspended && checkLock && !leaderPin && (
            <div className="mt-3">
              <button
                onClick={handleUnlockCheckboard}
                className="inline-block text-xs font-bold tracking-widest text-[#FFB366] border border-[#FFB366]/40 bg-[#FFB366]/10 hover:bg-[#FFB366]/20 px-3 py-1 rounded-full transition-colors"
              >
                🔒 조장 인증
              </button>
            </div>
          )}
          {!checkingSuspended && leaderPin && (
            <div className="mt-3 inline-block text-xs font-bold tracking-widest text-[#FFB366] border border-[#FFB366]/40 bg-[#FFB366]/10 px-3 py-1 rounded-full">
              🔓 {groupId}조 조장 모드
              <button onClick={clearLeaderPin} className="ml-2 underline text-[#A1A1AA] hover:text-[#F3F4F6]">해제</button>
            </div>
          )}
        </header>

        {isAdmin && <AdminRanking />}
        {isAdmin && <AdminCompletion />}


        <div className="flex justify-center gap-1 mb-6 bg-[#121215] p-1.5 rounded-xl border border-[#1F1F23] max-w-md mx-auto">
          {['150일 대장정', '이달의 명화 전시관', '우리 조 작품'].map(tab => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={'flex-1 text-center py-2 text-xs md:text-sm font-bold rounded-lg transition-all ' + (activeTab === tab ? 'bg-[#E67E22] text-white shadow-lg' : 'text-[#71717A] hover:text-[#A1A1AA]')}
            >
              {tab}
            </button>
          ))}
        </div>

        {activeTab !== '150일 대장정' && (
          <div className="flex justify-center gap-1.5 mb-8 bg-[#121215]/50 p-1 rounded-lg border border-[#1F1F23]/60 max-w-xs mx-auto">
            {openMonths.map(m => (
              <button
                key={m}
                onClick={() => setCurrentMonth(m)}
                className={'flex-1 text-center py-1 text-xs font-bold rounded transition-all ' + (currentMonth === m ? 'bg-[#27272A] text-[#E67E22] border border-[#E67E22]/30' : 'text-[#52525B] hover:text-[#A1A1AA]')}
              >
                {m}
              </button>
            ))}
          </div>
        )}

        {activeTab === '우리 조 작품' && (
          <div className="flex justify-end items-center gap-2 mb-4">
            <span className="text-xs text-[#52525B]">타 조 갤러리 순회:</span>
            <select value={selectedGroupToggle} onChange={handleGroupToggleChange} className="bg-[#121215] border border-[#27272A] rounded-lg px-3 py-1.5 text-xs text-[#A1A1AA] focus:outline-none focus:border-[#E67E22]">
              {ALL_GROUP_IDS.map((gid) => (
                <option key={gid} value={gid}>{gid}조 갤러리</option>
              ))}
            </select>
          </div>
        )}

        {/* 10월 확대 시 짤림을 막기 위해 컨테이너 패딩 가변 조정 */}
        <div className={'bg-[#121215] rounded-2xl border border-[#1F1F23] mb-8 text-center shadow-2xl relative transition-all duration-300 ' + (isOctober ? 'p-10 md:p-12' : 'p-5 md:p-8')}>
          
          {/* 원래 비율은 사수하되, 10월 선택 시에만 scale-110으로 그림을 10% 증폭 */} 
          <div
            className={'relative mx-auto rounded-xl overflow-hidden border inline-block transition-all duration-300 ' + (isOctober ? 'max-w-5xl transform scale-110 shadow-2xl' : isLargeMonth ? 'max-w-5xl' : 'max-w-2xl') + (isComplete ? ' border-[#FFB366]' : ' border-[#27272A]')}
            style={isComplete ? {
              boxShadow: '0 0 40px 8px rgba(255,179,102,0.55), 0 0 90px 20px rgba(255,179,102,0.25)',
              animation: 'paintingGlowPulse 2.4s ease-in-out infinite',
            } : undefined}
          >  
            {/* 액자 모드에서는 이 어두운 베이스가 컬러 '위'로 올라가고(z-[3]) 마스크도 여기 걸린다 */}
            <img 
              key={'base-' + artworkSrc}
              src={artworkSrc} 
              alt="Museum Base"
              style={isFramedArtwork ? getFramedBaseStyle(framedPercent) : undefined}
              className={'w-full h-auto max-h-[80vh] object-contain filter brightness-0 block transition-all duration-300' + (isFramedArtwork ? ' relative z-[3]' : '')}
            />
            
            {/* 컬러 레이어는 '그림 디코딩 + 진도 숫자'가 둘 다 준비된 뒤에만 DOM에 존재한다.
                준비 전엔 아예 렌더하지 않고(어두운 베이스만 보임), key로 탭·월마다 새로 마운트하며,
                transition을 걸지 않는다 → 전환 중 컬러 원본이 보일 수 있는 경로가 구조적으로 없다.
                액자 모드는 숫자와 무관하므로 그림 로딩만 기다린다. */}
            {(isFramedArtwork ? loadedSrc === artworkSrc : revealReady) && (
              <img 
                key={'color-' + artworkSrc}
                src={artworkSrc} 
                alt="Museum Color"
                style={isFramedArtwork ? { transform: FRAMED_ART.zoom, opacity: 1 } : getMaskStyle(progressPercent)}
                className={'absolute inset-0 w-full h-full object-contain filter brightness(115%) contrast(105%) block' + (isFramedArtwork ? ' z-[2]' : '')}
              />
            )}

            {/* 액자 어둠 — 액자 띠에만 검은 층을 덮고 진도율에 따라 걷힌다. 항상 맨 위(z-[4]) */}
            {isFramedArtwork && (
              <div
                aria-hidden="true"
                className="absolute inset-0 z-[4] bg-black pointer-events-none transition-all duration-300"
                style={{
                  transform: FRAMED_ART.zoom,
                  clipPath: FRAMED_ART.donut,
                  WebkitClipPath: FRAMED_ART.donut,
                  opacity: FRAMED_ART.dim * (1 - framedPercent / 100),
                }}
              />
            )}

          </div>
          {/* 150일 대장정 명화 캡션 — 밀레 《만종》 */}
          {activeTab === '150일 대장정' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《만종》 | 장프랑수아 밀레 · 1857–59</div>
              <div className="text-[15px] text-[#71717A] mt-1">오르세 미술관, 파리</div>
            </div>
          )}

          {/* 7월 명화 캡션 — 미켈란젤로 《아담의 창조》.
              ※ '150일 대장정' 탭은 currentMonth가 '7월'이어도 그림이 밀레 《만종》이므로 제외 */}
          {activeTab !== '150일 대장정' && currentMonth === '7월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《아담의 창조》 | 미켈란젤로 · 1511년경</div>
              <div className="text-[15px] text-[#71717A] mt-1">시스티나 경당 천장 프레스코, 바티칸</div>
            </div>
          )}

          {/* 8월 명화 캡션 ① 우리 조 작품 탭 */}
          {activeTab === '우리 조 작품' && currentMonth === '8월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《솔로몬 왕을 방문한 시바 여왕》 | 에드워드 포인터 · 1890</div>
              <div className="text-[15px] text-[#71717A] mt-1">뉴사우스웨일스 주립미술관, 시드니</div>
            </div>
          )}

          {/* 8월 명화 캡션 ② 이달의 명화 전시관 상단 */}
          {activeTab === '이달의 명화 전시관' && currentMonth === '8월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《시바 여왕이 출항하는 항구》 | 클로드 로랭 · 1648</div>
              <div className="text-[15px] text-[#71717A] mt-1">내셔널 갤러리, 런던</div>
            </div>
          )}

          {/* 9월 명화 캡션 ① 우리 조 작품 탭 */}
          {activeTab === '우리 조 작품' && currentMonth === '9월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《사랑하는 자(신부)》 | 단테 가브리엘 로세티 · 1865–66</div>
              <div className="text-[15px] text-[#71717A] mt-1">테이트 브리튼, 런던</div>
            </div>
          )}

          {/* 9월 명화 캡션 ② 이달의 명화 전시관 상단 */}
          {activeTab === '이달의 명화 전시관' && currentMonth === '9월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《아하수에로 앞의 에스더》 | 아르테미시아 젠틸레스키 · 1628–35년경</div>
              <div className="text-[15px] text-[#71717A] mt-1">메트로폴리탄 미술관, 뉴욕</div>
            </div>
          )}

          {/* 10월 명화 캡션 ① 우리 조 작품 탭 */}
          {activeTab === '우리 조 작품' && currentMonth === '10월' && (
            <div className="mt-10">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《그리스도의 변용》 | 라파엘로 · 1516–20</div>
              <div className="text-[15px] text-[#71717A] mt-1">바티칸 미술관, 바티칸</div>
            </div>
          )}

          {/* 10월 명화 캡션 ② 이달의 명화 전시관 상단 */}
          {activeTab === '이달의 명화 전시관' && currentMonth === '10월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《동방박사의 경배》 | 페테르 파울 루벤스 · 1609, 1628–29년 개작</div>
              <div className="text-[15px] text-[#71717A] mt-1">프라도 미술관, 마드리드</div>
            </div>
          )}

          {/* 11월 명화 캡션 ① 우리 조 작품 탭 */}
          {activeTab === '우리 조 작품' && currentMonth === '11월' && (
            <div className="mt-3">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《최후의 만찬》 | 레오나르도 다 빈치 · 1495–98</div>
              <div className="text-[15px] text-[#71717A] mt-1">산타 마리아 델레 그라치에 수도원, 밀라노</div>
            </div>
          )}
          {/* 그림이 확대되었을 때 수치 마진이 겹치지 않도록 간격 최적화 */}
          {showGroupFinal ? (
            <div className="grid grid-cols-2 gap-2 md:gap-6 mt-6">
              <div>
                <div className="text-[13px] md:text-[15px] text-[#52525B] font-bold">{selectedGroupToggle}조 11월 진도율</div>
                <div className="text-3xl md:text-5xl font-black text-[#E67E22] mt-1 tracking-tighter">
                  {progressReady ? progressPercent + '%' : '···'}
                </div>
              </div>
              <div>
                <div className="text-[13px] md:text-[15px] text-[#D4D4D8] font-bold">150일 최종 통독률</div>
                <div className="text-3xl md:text-5xl font-black text-[#FFB366] mt-1 tracking-tighter">
                  {selectedFinalPercent == null ? '···' : selectedFinalPercent.toFixed(1) + '%'}
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className={'text-[15px] text-[#52525B] font-bold tracking-widest uppercase transition-all ' + (isOctober ? 'mt-10' : 'mt-6')}>
                {activeTab === '우리 조 작품' ? selectedGroupToggle + '조 ' + currentMonth + ' 진도율' : activeTab + ' 진척도'}
              </div>
              <div className="text-5xl font-black text-[#E67E22] mt-1 tracking-tighter">
                {progressReady ? progressPercent + '%' : '\u00B7\u00B7\u00B7'}
              </div>
            </>
          )}

          {activeTab === '이달의 명화 전시관' && (
            <GroupMosaic
              groups={groupPercents['2026-' + currentMonth.replace('월', '').padStart(2, '0')]}
              paintingSrc={getMosaicArtwork(currentMonth)}
              currentGroupId={groupId}
              isAdmin={isAdmin}
              showFinalPercent={showFinalPercent}
            />
          )}

          {/* 8월 명화 캡션 ③ 모자이크 완성작 */}
          {activeTab === '이달의 명화 전시관' && currentMonth === '8월' &&
            (groupPercents['2026-08'] || []).length > 0 && (
            <div className="mt-4">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《솔로몬의 재판》 | 페테르 파울 루벤스 · 1617년경</div>
              <div className="text-[15px] text-[#71717A] mt-1">덴마크 국립미술관, 코펜하겐</div>
            </div>
          )}

          {/* 9월 명화 캡션 ③ 모자이크 완성작 */}
          {activeTab === '이달의 명화 전시관' && currentMonth === '9월' &&
            (groupPercents['2026-09'] || []).length > 0 && (
            <div className="mt-4">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《평화로운 왕국》 | 에드워드 힉스 · 1834년경</div>
              <div className="text-[15px] text-[#71717A] mt-1">국립미술관, 워싱턴 D.C.</div>
            </div>
          )}

          {/* 10월 명화 캡션 ③ 모자이크 완성작 */}
          {activeTab === '이달의 명화 전시관' && currentMonth === '10월' &&
            (groupPercents['2026-10'] || []).length > 0 && (
            <div className="mt-4">
              <div className="text-[15px] font-bold text-[#D4D4D8]">《선한 사마리아인 (들라크루아 모작)》 | 빈센트 반 고흐 · 1890</div>
              <div className="text-[15px] text-[#71717A] mt-1">크뢸러-뮐러 미술관, 오테를로</div>
            </div>
          )}
        </div>

        {activeTab === '우리 조 작품' && String(selectedGroupToggle) === String(groupId) && (
          <div className="bg-[#121215] p-6 rounded-2xl border border-[#1F1F23] shadow-xl">
            <div className="mb-4">
              <h3 className="text-base font-bold text-[#F4F4F5] flex items-center gap-2">
                <span>{groupId}조의 성경통독</span>
                <span className="text-xs text-[#E67E22] bg-[#E67E22]/10 px-2 py-0.5 rounded-full font-medium">{currentMonth} 체크판</span>
              </h3>
            </div>
            
            <div className="flex gap-2 mb-6">
              <input type="text" value={memberInput} onChange={(e) => setMemberInput(e.target.value)} placeholder="조원 이름을 쉼표로 구분하여 입력 (예: 최경미, 이지민, 홍길동)" className="flex-1 bg-[#18181C] border border-[#27272A] rounded-xl px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#E67E22] placeholder:text-[#3F3F46]" />
              <button onClick={handleRegisterMembers} className="bg-[#E67E22] hover:bg-[#D35400] text-white px-5 py-2.5 rounded-xl text-sm font-bold transition-colors shadow-lg shadow-[#E67E22]/10">명단 저장</button>
            </div>

            {checkingSuspended && (
              <p role="status" className="mb-3 text-sm font-medium text-[#FFB366]">
                성경통독 체크가 중단되었습니다. 기존 기록은 열람할 수 있습니다.
              </p>
            )}

            {/* 통독 범위 툴팁 사용 안내 — 글자 크기: text-xs(12px)에서 20% 키운 14.4px */}
            <div className="mb-3 flex items-center gap-1.5 text-[#71717A]" style={{ fontSize: '14.4px' }}>
              <span>📖</span>
              <span>날짜를 탭하면 그날의 통독 범위를 확인할 수 있어요. 한번 더 탭하면 닫혀요. (PC에서는 마우스를 올리면 보여요.)</span>
            </div>

            <div className="rounded-xl border border-[#1F1F23] bg-[#0E0E11]">
              {/* 날짜 헤더 — 별도 div, sticky top-0으로 페이지(뷰포트) 스크롤 기준 고정.
                  ※ 부모에 overflow-hidden/auto가 있으면 sticky가 그 박스에 갇혀 무효화되므로 절대 넣지 말 것. */}
              <div ref={headerScrollRef} className="overflow-x-hidden sticky top-0 z-20 bg-[#141416] rounded-t-xl">
                <table style={{ tableLayout: 'fixed', width: finalTableWidth }} className="text-sm text-center">
                  <colgroup>
                    <col style={{ width: NAME_COL_WIDTH }} />
                    {showFinalPercent && <col style={{ width: FINAL_COL_WIDTH }} />}
                    {Array.from({ length: targetDays }).map((_, i) => <col key={i} style={{ width: DAY_COL_WIDTH }} />)}
                  </colgroup>
                  <thead>
                    <tr className="bg-[#141416] text-[#52525B] border-b border-[#1F1F23] text-sm font-bold">
                      <th className="py-3 px-4 text-left sticky left-0 bg-[#141416] text-[#A1A1AA] z-30 border-r border-[#1F1F23] whitespace-nowrap">이름</th>
                      {showFinalPercent && (
                        <th style={{ left: NAME_COL_WIDTH }} className="py-2 px-1 sticky bg-[#141416] text-[#E67E22] z-30 border-r border-[#1F1F23] text-xs leading-tight whitespace-nowrap">
                          최종<br />통독률
                        </th>
                      )}
                      {Array.from({ length: targetDays }).map((_, i) => {
                        const isWeekEnd = readingDates[i] && readingDates[i].getDay() === 6;
                        const displayDate = readingDates[i] ? readingDates[i].getDate() : i + 1;
                        const dayKey = '2026-' + monthString + '-' + String(i + 1).padStart(2, '0');
                        const isFutureDay = toGlobalIndex(dayKey) > todayGlobal;
                        const { pct: dayPct, full: isFullColumn } = getDayInfo(dayKey);
                        const isPerfect = !isFutureDay && isFullColumn;                   // 전원 체크 → 금색(완전체)
                        const isNearFull = !isFutureDay && !isPerfect && dayPct >= LIT_THRESHOLD; // 90~99% → 은색
                        const dayColor = isPerfect ? '#FFD700' : isNearFull ? '#D4D4D8' : null;
                        return (
                          <th
                            key={i}
                            onMouseEnter={(e) => handleTipEnter(e, i)}
                            onMouseLeave={handleTipLeave}
                            onClick={(e) => handleTipClick(e, i)}
                            className={'py-3 px-2 font-mono text-[#71717A] cursor-pointer select-none' + (isWeekEnd ? ' border-r border-[#33333A]' : '')}
                          >
                            <div style={isPerfect
                                ? { color: '#FFD700', textShadow: '0 0 6px rgba(255,215,0,0.9), 0 0 14px rgba(255,179,102,0.6), 0 0 24px rgba(255,179,102,0.35)' }
                                : isNearFull ? { color: '#D4D4D8' } : undefined}>{displayDate}</div>
                            <div style={{ fontSize: '11px', marginTop: '2px', fontWeight: dayColor ? 700 : 400, color: dayColor || '#52525B' }}>
                              {isFutureDay ? '\u00A0' : dayPct + '%' + (isPerfect ? '✓' : '')}
                            </div>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                </table>
              </div>

              {/* 표 본문 — 가로 스크롤은 여기서만, 세로는 페이지 스크롤 그대로 */}
              <div ref={bodyScrollRef} onScroll={handleBodyScroll} className="overflow-x-auto rounded-b-xl">
                <table style={{ tableLayout: 'fixed', width: finalTableWidth }} className="text-sm text-center">
                  <colgroup>
                    <col style={{ width: NAME_COL_WIDTH }} />
                    {showFinalPercent && <col style={{ width: FINAL_COL_WIDTH }} />}
                    {Array.from({ length: targetDays }).map((_, i) => <col key={i} style={{ width: DAY_COL_WIDTH }} />)}
                  </colgroup>
                  <tbody className="divide-y divide-[#1F1F23]">
                    {processedMembers.map((member) => (
                      /* [비활성 흐림 처리 — 임시 비활성화]
                         되살리려면 아래 tr의 className을 다음으로 교체:
                         className={'hover:bg-[#18181C]/50 transition-all ' + (member.isInactive ? 'opacity-30 bg-black/40' : '')} */
                      <tr key={member.id} className="hover:bg-[#18181C]/50 transition-all">
                        <td className="py-3 px-4 font-bold text-left text-sm text-[#D4D4D8] sticky left-0 bg-[#121215] border-r border-[#1F1F23] z-10 whitespace-nowrap">
                          <span className="flex items-center gap-1.5">
                            {member.name}
                            {/* [비활성 💤 아이콘 — 임시 비활성화. 되살리려면 주석 해제]
                            {member.isInactive && <span title="5일 이상 미체크">💤</span>}
                            */}
                          </span>
                        </td>
                        {showFinalPercent && (() => {
                          const checked = finalReadingCounts.get(member.name) || 0;
                          const pct = getFinalPercent(checked, TOTAL_150_DAYS);
                          const full = checked === TOTAL_150_DAYS;
                          const color = full ? '#FFD700' : pct >= LIT_THRESHOLD ? '#D4D4D8' : '#71717A';
                          return (
                            <td style={{ left: NAME_COL_WIDTH, color, textShadow: full ? '0 0 6px rgba(255,215,0,0.9), 0 0 14px rgba(255,179,102,0.6)' : undefined }} className="py-3 px-1 sticky bg-[#121215] border-r border-[#1F1F23] z-10 whitespace-nowrap text-xs font-bold">
                              {loadedGroupId !== String(groupId) ? '···' : full ? '100%✓' : pct.toFixed(1) + '%'}
                            </td>
                          );
                        })()}
                        {Array.from({ length: targetDays }).map((_, i) => {
                          const dateStr = '2026-' + monthString + '-' + String(i + 1).padStart(2, '0');
                          const isChecked = logs.some(l => l.member_name === member.name && l.check_date === dateStr);
                          const isWeekEnd = readingDates[i] && readingDates[i].getDay() === 6;
                          return (
                            <td key={i} className={'py-3 px-2' + (isWeekEnd ? ' border-r border-[#33333A]' : '')}>
                              <input
                                type="checkbox"
                                checked={isChecked}
                                disabled={checkingSuspended || (checkLock && !leaderPin)}
                                onChange={(e) => handleCheckboxToggle(member.name, dateStr, e.target.checked)}
                                className={'accent-[#E67E22] h-4 w-4 rounded border-[#27272A] bg-[#18181C] ' + (checkingSuspended ? 'cursor-default' : checkLock && !leaderPin ? 'cursor-not-allowed opacity-40' : 'cursor-pointer')}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* [비활성 안내 문구 — 임시 비활성화. 되살리려면 주석 해제]
            <div className="mt-3 flex items-center gap-1.5 text-xs text-white">
              <span>💤</span>
              <span>최근 5일 이상 체크 안 하신 분은 흐리게 표시되고 명단 하단으로 이동해요</span>
            </div>
            */}
          </div>
        )}

        {/* 통독 범위 툴팁 — position:fixed(뷰포트 기준)라 sticky 헤더의 overflow에 안 잘림 */}
        {readingTip && (
          <div
            style={{ position: 'fixed', left: readingTip.x, top: readingTip.y + 6, transform: 'translateX(-50%)', zIndex: 60 }}
            className="bg-[#1F1F23] border border-[#E67E22]/50 text-[#F3F4F6] text-[13px] font-bold px-3 py-2 rounded-lg shadow-2xl whitespace-nowrap pointer-events-none"
          >
            <span className="text-[#E67E22]">📖</span> {readingTip.text}
          </div>
        )}
      </div>
    </div>
  );
}
