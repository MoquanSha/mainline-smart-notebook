package main

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var isoDateText = regexp.MustCompile(`\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b`)
var monthDayText = regexp.MustCompile(`(\d{1,2})月(\d{1,2})日`)
var tomorrowText = regexp.MustCompile("明天|明晚")
var todayText = regexp.MustCompile("今天|今晚|今早|今日")

func dateIn(s string, base time.Time) string {
	if m := isoDateText.FindStringSubmatch(s); m != nil {
		return fmt.Sprintf("%s-%02d-%02d", m[1], int(number(m[2])), int(number(m[3])))
	}
	if m := monthDayText.FindStringSubmatch(s); m != nil {
		return fmt.Sprintf("%04d-%02d-%02d", base.Year(), int(number(m[1])), int(number(m[2])))
	}
	if tomorrowText.MatchString(s) {
		return base.AddDate(0, 0, 1).Format("2006-01-02")
	}
	if todayText.MatchString(s) {
		return base.Format("2006-01-02")
	}
	return ""
}

var colonClock = regexp.MustCompile(`(?:^|\D)([01]?\d|2[0-3])[:：]([0-5]\d)(?:\D|$)`)
var wordClock = regexp.MustCompile(`(凌晨|早上|上午|中午|下午|晚上|今晚)?\s*([一二两三四五六七八九十]+|\d{1,2})\s*点\s*(半|一刻|三刻|([0-5]?\d)\s*分?)?`)
var periodWord = regexp.MustCompile("凌晨|早上|上午|中午|下午|晚上|今晚")
var rangeMark = regexp.MustCompile("到|至|[-~～—]")
var hourRange = regexp.MustCompile(`(?:(?:持续|大约|大概|约|差不多|应该(?:也)?要)\s*)?([一二两三四五六七八九十\d]+)\s*(?:到|至|[-~～])?\s*([一二两三四五六七八九十\d]+)?\s*(?:个)?(?:小时|钟头)`)
var approxHours = regexp.MustCompile("[一二两三四五六七八九十]{2}")

func chineseNum(s string) float64 {
	if n, e := strconv.ParseFloat(s, 64); e == nil {
		return n
	}
	d := map[rune]float64{'零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10}
	k := []rune(s)
	if len(k) == 1 {
		return d[k[0]]
	}
	if len(k) == 2 {
		a, ok := d[k[0]]
		b, yes := d[k[1]]
		if ok && yes {
			return (a + b) / 2
		}
	}
	return 0
}
func clockIn(s string) int {
	if m := colonClock.FindStringSubmatch(s); m != nil {
		return int(number(m[1])*60 + number(m[2]))
	}
	m := wordClock.FindStringSubmatch(s)
	if m == nil {
		return -1
	}
	p := m[1]
	if p == "" {
		for _, c := range []string{"晚上", "今晚", "下午", "中午", "早上", "上午"} {
			if strings.Contains(s, c) {
				p = c
				break
			}
		}
	}
	h := chineseNum(m[2])
	minute := int(number(m[4]))
	switch m[3] {
	case "半":
		minute = 30
	case "一刻":
		minute = 15
	case "三刻":
		minute = 45
	}
	if oneOf(p, "下午", "晚上", "今晚") && h < 12 {
		h += 12
	}
	if p == "中午" && h < 11 {
		h += 12
	}
	if oneOf(p, "凌晨", "早上", "上午") && h == 12 {
		h = 0
	}
	if h > 23 || minute > 59 {
		return -1
	}
	return int(h*60) + minute
}
func durationIn(s string) (int, bool) {
	m := hourRange.FindStringSubmatch(clean(s, 800))
	if m == nil {
		return 0, false
	}
	a, b := chineseNum(m[1]), chineseNum(m[2])
	if b != 0 {
		a = (a + b) / 2
	}
	if a <= 0 || a > 12 {
		return 0, false
	}
	return int(math.Round(a * 60)), b != 0 || approxHours.MatchString(m[1])
}
func timeString(m int) string { return clockValue(float64((m%1440 + 1440) % 1440)) }
func clockRangeIn(s string) (int, string) {
	ms := wordClock.FindAllStringIndex(s, -1)
	for i := 1; i < len(ms); i++ {
		a, b := ms[i-1], ms[i]
		if !rangeMark.MatchString(s[a[1]:b[0]]) {
			continue
		}
		from, till := clockIn(s[a[0]:a[1]]), clockIn(s[b[0]:b[1]])
		if from < 0 || till < 0 {
			continue
		}
		if !periodWord.MatchString(s[b[0]:b[1]]) && from >= 720 && till < from {
			till += 720
		}
		if till > from && till-from <= 720 {
			return till - from, timeString(till)
		}
	}
	return 0, ""
}

var chainMarker = regexp.MustCompile("之后|然后|接着|吃完")
var pmChain = regexp.MustCompile("(?i)晚饭|吃完(?:饭)?|KTV|唱K|晚上")
var ktvWord = regexp.MustCompile("(?i)KTV|唱K|唱歌")
var mealWord = regexp.MustCompile("聚餐|吃饭|晚饭|午饭")
var chainMeal = regexp.MustCompile(`(?:之后|然后|接着).{0,24}(?:聚餐|吃饭|晚饭|午饭)|(?:剧本杀|密室|桌游).{0,80}(?:聚餐|吃饭|晚饭|午饭)`)
var chainKtv = regexp.MustCompile(`(?i)(?:吃完(?:饭)?(?:之后|后)?|之后|然后|接着).{0,30}(?:KTV|唱K|唱歌)`)

func chainEvents(text string, base time.Time) []row {
	s := clean(text, 1200)
	clock := clockIn(s)
	duration, estimate := durationIn(s)
	out := []row{}
	if clock < 0 || duration == 0 || !chainMarker.MatchString(s) {
		return out
	}
	if clock < 420 && pmChain.MatchString(s) {
		clock += 720
	}
	date := first(dateIn(s, base), base.Format("2006-01-02"))
	name := "后续活动"
	switch {
	case strings.Contains(s, "剧本杀"):
		name = "剧本杀"
	case strings.Contains(s, "密室"):
		name = "密室"
	case strings.Contains(s, "桌游"):
		name = "桌游"
	case ktvWord.MatchString(s):
		name = "KTV"
	case mealWord.MatchString(s):
		name = "吃饭"
	}
	cursor := clock
	add := func(label, detail, next, why string, dur int, confirm bool) {
		stamp := timeString(cursor)
		out = append(out, row{"title": stamp + " " + label, "detail": detail, "eventDate": date, "eventTime": stamp, "eventEndTime": timeString(cursor + dur), "departureTime": "", "preparationMinutes": 0, "eventDurationMinutes": dur, "nextAction": stamp + " " + next, "leadMinutes": 0, "needsConfirmation": confirm, "uncertaintyReason": why})
		cursor += dur
	}
	why := ""
	if estimate {
		why = "原文使用了约数，已按中间值暂排，请确认实际结束时间。"
	}
	add(name, fmt.Sprintf("%s 从 %s 开始，原文估计持续约 %g 小时。", name, timeString(cursor), math.Round(float64(duration)/6)/10), "开始"+name, why, duration, estimate)
	after := name
	if chainMeal.MatchString(s) {
		add("吃饭", "安排在 "+name+" 结束后用餐，暂按 60 分钟预留。", "开始吃饭", "用餐时长未明确，暂按 1 小时排入，采用前请确认。", 60, true)
		after = "用餐"
	}
	if chainKtv.MatchString(s) {
		ix := ktvWord.FindStringIndex(s)
		m, _ := durationIn(s[ix[0]:])
		why := "KTV 使用了原文的约数时长，采用前请确认实际结束时间。"
		if m == 0 {
			m = 120
			why = "KTV 时长未明确，暂按 2 小时排入，采用前请确认。"
		}
		add("KTV", fmt.Sprintf("安排在%s后，暂按 %g 小时预留。", after, float64(m)/60), "前往 KTV", why, m, true)
	}
	if len(out) < 2 {
		return []row{}
	}
	return out
}

var namedActivity = regexp.MustCompile("看电影|电影|会议|开会|集合|约会|面试|上课|航班|飞机|火车|高铁|聚餐|吃饭|活动|看病|就诊|演出|比赛")
var timedCommit = regexp.MustCompile("今天|明天|今晚|今早|上午|下午|晚上|中午|早上|要|得|会|安排|需要|参加|去")
var leadText = regexp.MustCompile(`提前(?:个)?\s*(\d{1,3})(?:\s*(?:到|至|[-~～]))?\s*(\d{1,3})?\s*分钟?`)
var prepWord = regexp.MustCompile("准备|出发|前往|赶往")
var labelCleaners = []*regexp.Regexp{regexp.MustCompile(`(?:今天|明天|今晚|今早|上午|下午|晚上|中午|早上)?\s*\d{1,2}(?:[:：][0-5]\d|\s*点\s*(?:半|一刻|三刻|[0-5]?\d\s*分?)?)`), regexp.MustCompile(`(?:到|至|[-~～—])\s*`), regexp.MustCompile(`^(?:我|我们|下午|晚上|今天|明天)?(?:要|得|会|安排|需要)?\s*`), regexp.MustCompile(`(?:然后|之后|大概|差不多|计划).*`)}
var labelPunc = regexp.MustCompile("[，,。；;]+")

func temporalEvent(text string, base time.Time) row {
	s := clean(text, 5000)
	clock := clockIn(s)
	activity := namedActivity.FindString(s)
	if clock < 0 || (activity == "" && !timedCommit.MatchString(s)) {
		return nil
	}
	date := first(dateIn(s, base), base.Format("2006-01-02"))
	if tomorrowText.MatchString(s) {
		date = base.AddDate(0, 0, 1).Format("2006-01-02")
	}
	lead := 0
	if m := leadText.FindStringSubmatch(s); m != nil {
		lead = int(max(number(m[1]), number(m[2])))
	}
	prep := 0
	dep := ""
	parts := []string{}
	if lead > 0 {
		when := max(0, clock-lead)
		dep = timeString(when)
		if prepWord.MatchString(s) {
			prep = 20
			parts = append(parts, timeString(when-prep)+" 开始准备")
		}
		parts = append(parts, dep+" 出发")
	}
	dur, end := clockRangeIn(s)
	if dur == 0 {
		dur, _ = durationIn(s)
		if dur > 0 {
			end = timeString(clock + dur)
		}
	}
	switch {
	case strings.Contains(s, "电影"):
		activity = "看电影"
	case strings.Contains(s, "会议") || strings.Contains(s, "开会"):
		activity = "参加会议"
	case strings.Contains(s, "面试"):
		activity = "参加面试"
	case strings.Contains(s, "上课"):
		activity = "上课"
	case strings.Contains(s, "聚餐") || strings.Contains(s, "吃饭"):
		activity = "聚餐"
	default:
		v := clean(s, 300)
		for _, re := range labelCleaners {
			v = re.ReplaceAllString(v, "")
		}
		activity = first(clean(labelPunc.ReplaceAllString(v, " "), 72), activity, "固定安排")
	}
	prefix, verb := "", "开始"
	if strings.Contains(s, "集合") {
		prefix, verb = "集合", "集合"
	}
	stamp := timeString(clock)
	parts = append(parts, stamp+" "+verb)
	return row{"title": strings.Replace(stamp+" "+prefix+activity, "集合集合", "集合", 1), "detail": s, "eventDate": date, "eventTime": stamp, "eventEndTime": end, "departureTime": dep, "preparationMinutes": prep, "eventDurationMinutes": dur, "nextAction": strings.Join(parts, "，"), "leadMinutes": lead}
}

var dateHint = regexp.MustCompile("今天|明天|今晚|今早|上午|下午|晚上|中午|早上")
var hasDate = regexp.MustCompile("今天|明天|今晚|今早|明早|明晚")

func temporalEvents(text string, base time.Time) []row {
	s := clean(text, 5000)
	if chain := chainEvents(s, base); len(chain) > 0 {
		return chain
	}
	ms := wordClock.FindAllStringIndex(s, -1)
	out := []row{}
	if len(ms) < 2 {
		if e := temporalEvent(s, base); e != nil {
			out = append(out, e)
		}
		return out
	}
	starts := []int{0}
	for i := 1; i < len(ms); i++ {
		if !rangeMark.MatchString(s[ms[i-1][1]:ms[i][0]]) {
			starts = append(starts, i)
		}
	}
	hint := dateHint.FindString(s)
	for i, idx := range starts {
		start, end := ms[idx][0], len(s)
		if i+1 < len(starts) {
			end = ms[starts[i+1]][0]
		}
		seg := s[start:end]
		d, p := "", ""
		if !hasDate.MatchString(seg) {
			d = hint
		}
		if !periodWord.MatchString(seg) {
			prev := periodWord.FindAllString(s[:start], -1)
			if len(prev) > 0 {
				p = prev[len(prev)-1]
			}
		}
		if e := temporalEvent(d+p+seg, base); e != nil && !slices.ContainsFunc(out, func(v row) bool { return e["eventTime"] == v["eventTime"] && e["title"] == v["title"] }) {
			out = append(out, e)
		}
	}
	return out
}
