"""Foreground desktop assistant for BOSS chat pages.

This script intentionally operates only on the user's visible desktop window.
It does not read BOSS internal APIs, DevTools, or hidden browser state.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


try:
    import pyautogui
except Exception as exc:  # pragma: no cover - depends on user's Python env
    pyautogui = None  # type: ignore[assignment]
    PYAUTOGUI_IMPORT_ERROR = exc
else:
    PYAUTOGUI_IMPORT_ERROR = None


@dataclass
class Rect:
    left: int
    top: int
    right: int
    bottom: int
    ok: bool = False

    @property
    def width(self) -> int:
        return max(0, self.right - self.left)

    @property
    def height(self) -> int:
        return max(0, self.bottom - self.top)


@dataclass
class ResultMatch:
    x: int
    y: int
    text: str
    method: str
    confidence: float


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), flush=True)


def normalized_text(value: str | None, limit: int = 200) -> str:
    return " ".join((value or "").split()).strip()[:limit]


def compact_text(value: str | None) -> str:
    text = normalized_text(value, 500).lower()
    for char in " \t\r\n　·•|｜,，.。:：;；-—_()（）[]【】{}<>《》/\\\"'“”‘’":
        text = text.replace(char, "")
    return text


def set_dpi_awareness() -> None:
    if sys.platform != "win32":
        return
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def get_screen_info() -> dict[str, int]:
    if pyautogui is None:
        return {}
    try:
        size = pyautogui.size()
        return {"width": int(size.width), "height": int(size.height), "left": 0, "top": 0}
    except Exception:
        return {}


def get_foreground_hwnd() -> int:
    if sys.platform != "win32":
        return 0
    try:
        return int(ctypes.windll.user32.GetForegroundWindow())
    except Exception:
        return 0


def get_foreground_rect() -> Rect:
    if sys.platform != "win32":
        screen = get_screen_info()
        return Rect(0, 0, int(screen.get("width", 0)), int(screen.get("height", 0)), False)

    class WinRect(ctypes.Structure):
        _fields_ = [
            ("left", ctypes.c_long),
            ("top", ctypes.c_long),
            ("right", ctypes.c_long),
            ("bottom", ctypes.c_long),
        ]

    rect = WinRect()
    try:
        hwnd = ctypes.windll.user32.GetForegroundWindow()
        if hwnd and ctypes.windll.user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return Rect(int(rect.left), int(rect.top), int(rect.right), int(rect.bottom), True)
    except Exception:
        pass
    screen = get_screen_info()
    return Rect(0, 0, int(screen.get("width", 0)), int(screen.get("height", 0)), False)


def activate_boss_window() -> bool:
    if pyautogui is None:
        return False
    title_hints = ["BOSS直聘", "BOSS", "Boss", "zhipin", "Edge", "Chrome"]
    try:
        for hint in title_hints:
            for window in pyautogui.getWindowsWithTitle(hint):
                try:
                    if getattr(window, "isMinimized", False):
                        window.restore()
                    window.activate()
                    time.sleep(0.35)
                    return True
                except Exception:
                    continue
    except Exception:
        pass
    return False


def clipboard_get() -> str | None:
    try:
        import tkinter as tk

        root = tk.Tk()
        root.withdraw()
        try:
            value = root.clipboard_get()
        except Exception:
            value = None
        root.destroy()
        return value
    except Exception:
        return None


def clipboard_set(text: str) -> bool:
    try:
        import tkinter as tk

        root = tk.Tk()
        root.withdraw()
        root.clipboard_clear()
        root.clipboard_append(text)
        root.update()
        root.destroy()
        return True
    except Exception:
        return False


class Toast:
    def __init__(self, company: str, contact_name: str, role: str, summary: str, keyword: str, has_draft: bool):
        self.root = None
        try:
            import tkinter as tk

            root = tk.Tk()
            root.overrideredirect(True)
            root.attributes("-topmost", True)
            root.configure(bg="#ffffff")
            width, height = 430, 168
            screen_width = root.winfo_screenwidth()
            x = max(0, screen_width - width - 24)
            root.geometry(f"{width}x{height}+{x}+24")
            title = " · ".join([part for part in [company, contact_name] if part]) or "BOSS 会话定位"
            draft_line = "回复将保留在系统剪切板，可直接粘贴" if has_draft else "搜索词会用于自动定位"
            text = "\n".join(
                line
                for line in [
                    title,
                    role,
                    f"搜索：{keyword}" if keyword else "搜索：无可用公司/HR 信息",
                    draft_line,
                    summary,
                ]
                if line
            )
            label = tk.Label(
                root,
                text=text,
                justify="left",
                anchor="nw",
                bg="#ffffff",
                fg="#0f172a",
                font=("Microsoft YaHei UI", 10),
                padx=14,
                pady=12,
                wraplength=400,
            )
            label.pack(fill="both", expand=True)
            root.update()
            self.root = root
        except Exception:
            self.root = None

    def pump(self, seconds: float) -> None:
        if self.root is None:
            time.sleep(seconds)
            return
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                self.root.update()
            except Exception:
                break
            time.sleep(0.05)

    def close(self) -> None:
        if self.root is None:
            return
        try:
            self.root.destroy()
        except Exception:
            pass


def make_capture(debug_dir: Path, trace_id: str, screenshots: list[str]):
    def capture(step: str) -> None:
        if pyautogui is None:
            return
        try:
            debug_dir.mkdir(parents=True, exist_ok=True)
            image = pyautogui.screenshot()
            path = debug_dir / f"boss_pygui_{trace_id}_{step}.png"
            image.save(path)
            screenshots.append(str(path))
        except Exception:
            return

    return capture


def read_float_env(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except Exception:
        return default


def read_int_env(name: str, default: int) -> int:
    try:
        return int(float(os.environ.get(name, default)))
    except Exception:
        return default


def point_from_config(base_left: int, base_top: int, width: int, height: int, kind: str) -> tuple[int, int]:
    explicit_x = read_int_env(f"BOSS_MANUAL_{kind}_X", -1)
    explicit_y = read_int_env(f"BOSS_MANUAL_{kind}_Y", -1)
    if explicit_x >= 0 and explicit_y >= 0:
        return explicit_x, explicit_y

    if kind == "SEARCH":
        offset_x = read_int_env("BOSS_MANUAL_SEARCH_OFFSET_X", 290)
        offset_y = read_int_env("BOSS_MANUAL_SEARCH_OFFSET_Y", 215)
        ratio_x = read_float_env("BOSS_MANUAL_SEARCH_RATIO_X", 0.242)
        ratio_y = read_float_env("BOSS_MANUAL_SEARCH_RATIO_Y", 0.256)
    else:
        offset_x = read_int_env("BOSS_MANUAL_RESULT_OFFSET_X", 290)
        offset_y = read_int_env("BOSS_MANUAL_RESULT_OFFSET_Y", 300)
        ratio_x = read_float_env("BOSS_MANUAL_RESULT_RATIO_X", 0.242)
        ratio_y = read_float_env("BOSS_MANUAL_RESULT_RATIO_Y", 0.411)

    x = base_left + offset_x if offset_x >= 0 else base_left + round(width * ratio_x)
    y = base_top + offset_y if offset_y >= 0 else base_top + round(height * ratio_y)
    return int(x), int(y)


def build_search_keyword(explicit_keyword: str, contact_name: str, company: str, role: str) -> str:
    # BOSS chat search is usually most effective by HR name; company is the fallback.
    return (
        normalized_text(explicit_keyword, 80)
        or normalized_text(contact_name, 80)
        or normalized_text(company, 80)
        or normalized_text(role, 80)
    )


def match_score(text: str, contact_name: str, company: str) -> float:
    compact = compact_text(text)
    hr = compact_text(contact_name)
    brand = compact_text(company)
    score = 0.0
    if hr and hr in compact:
        score += 0.62
    if brand and brand in compact:
        score += 0.38
    if hr and brand:
        return score if score >= 1.0 else 0.0
    if hr:
        return score if score >= 0.62 else 0.0
    if brand:
        return score if score >= 0.38 else 0.0
    return 0.0


def find_result_with_uia(
    hwnd: int,
    window_rect: Rect,
    search_y: int,
    contact_name: str,
    company: str,
) -> tuple[ResultMatch | None, dict[str, Any]]:
    if not hwnd:
        return None, {"available": False, "error": "foreground_window_not_found"}
    if not (contact_name or company):
        return None, {"available": False, "error": "missing_contact_and_company"}

    try:
        from pywinauto import Desktop
    except Exception as exc:
        return None, {"available": False, "error": f"pywinauto_unavailable: {exc}"}

    try:
        window = Desktop(backend="uia").window(handle=hwnd)
        descendants = window.descendants()
    except Exception as exc:
        return None, {"available": True, "error": f"uia_descendants_failed: {exc}"}

    area_left = window_rect.left
    area_right = window_rect.left + min(window_rect.width, read_int_env("BOSS_MANUAL_RESULT_AREA_WIDTH", 620))
    area_top = max(window_rect.top, search_y - 20)
    area_bottom = window_rect.bottom
    row_height = max(42, read_int_env("BOSS_MANUAL_RESULT_ROW_HEIGHT", 76))
    elements: list[dict[str, Any]] = []

    for element in descendants:
        try:
            text = normalized_text(element.window_text() or getattr(element.element_info, "name", ""), 240)
            if not text:
                continue
            rect = element.rectangle()
            left, top, right, bottom = int(rect.left), int(rect.top), int(rect.right), int(rect.bottom)
            if right <= left or bottom <= top:
                continue
            center_x = (left + right) // 2
            center_y = (top + bottom) // 2
            if not (area_left <= center_x <= area_right and area_top <= center_y <= area_bottom):
                continue
            elements.append(
                {
                    "text": text,
                    "left": left,
                    "top": top,
                    "right": right,
                    "bottom": bottom,
                    "centerX": center_x,
                    "centerY": center_y,
                    "bucket": int(max(0, center_y - area_top) // row_height),
                }
            )
        except Exception:
            continue

    rows: dict[int, dict[str, Any]] = {}
    for item in elements:
        bucket = int(item["bucket"])
        row = rows.setdefault(
            bucket,
            {
                "texts": [],
                "left": item["left"],
                "top": item["top"],
                "right": item["right"],
                "bottom": item["bottom"],
                "centerYs": [],
            },
        )
        row["texts"].append(str(item["text"]))
        row["left"] = min(int(row["left"]), int(item["left"]))
        row["top"] = min(int(row["top"]), int(item["top"]))
        row["right"] = max(int(row["right"]), int(item["right"]))
        row["bottom"] = max(int(row["bottom"]), int(item["bottom"]))
        row["centerYs"].append(int(item["centerY"]))

    candidates: list[ResultMatch] = []
    for row in rows.values():
        text = " ".join(dict.fromkeys(row["texts"]))
        score = match_score(text, contact_name, company)
        if score <= 0:
            continue
        center_y_values = row["centerYs"] or [int(row["top"]) + (int(row["bottom"]) - int(row["top"])) // 2]
        click_x = max(area_left + 24, min(int(row["left"]) + 28, area_right - 20))
        click_y = int(sum(center_y_values) / len(center_y_values))
        candidates.append(ResultMatch(click_x, click_y, text[:300], "uia_row_text", score))

    # If the HR and company are split across nearby accessibility nodes, build a sliding band.
    if not candidates and elements:
        for anchor in elements:
            band = [
                item
                for item in elements
                if abs(int(item["centerY"]) - int(anchor["centerY"])) <= max(42, row_height // 2)
            ]
            text = " ".join(dict.fromkeys(str(item["text"]) for item in band))
            score = match_score(text, contact_name, company)
            if score <= 0:
                continue
            click_x = max(area_left + 24, min(int(anchor["left"]) + 28, area_right - 20))
            click_y = int(anchor["centerY"])
            candidates.append(ResultMatch(click_x, click_y, text[:300], "uia_nearby_text", score))

    candidates.sort(key=lambda item: (-item.confidence, item.y, item.x))
    debug = {
        "available": True,
        "error": "",
        "elements": len(elements),
        "rows": len(rows),
        "targetHr": contact_name,
        "targetCompany": company,
        "area": {"left": area_left, "top": area_top, "right": area_right, "bottom": area_bottom},
    }
    return (candidates[0] if candidates else None), debug


def find_clickable_text_with_uia(
    hwnd: int,
    window_rect: Rect,
    patterns: list[str],
    area: str = "all",
) -> tuple[tuple[int, int, str] | None, dict[str, Any]]:
    if not hwnd:
        return None, {"available": False, "error": "foreground_window_not_found"}
    try:
        from pywinauto import Desktop
    except Exception as exc:
        return None, {"available": False, "error": f"pywinauto_unavailable: {exc}"}

    try:
        window = Desktop(backend="uia").window(handle=hwnd)
        descendants = window.descendants()
    except Exception as exc:
        return None, {"available": True, "error": f"uia_descendants_failed: {exc}"}

    top_limit = window_rect.top
    bottom_limit = window_rect.bottom
    if area == "bottom":
        top_limit = window_rect.top + int(window_rect.height * 0.50)
    elif area == "right":
        top_limit = window_rect.top + int(window_rect.height * 0.12)

    checked = 0
    for element in descendants:
        try:
            text = normalized_text(element.window_text() or getattr(element.element_info, "name", ""), 120)
            if not text:
                continue
            checked += 1
            if not any(pattern in text for pattern in patterns):
                continue
            rect = element.rectangle()
            left, top, right, bottom = int(rect.left), int(rect.top), int(rect.right), int(rect.bottom)
            if right <= left or bottom <= top:
                continue
            center_x = (left + right) // 2
            center_y = (top + bottom) // 2
            if not (window_rect.left <= center_x <= window_rect.right and top_limit <= center_y <= bottom_limit):
                continue
            return (center_x, center_y, text), {
                "available": True,
                "checked": checked,
                "matchedText": text,
                "area": area,
            }
        except Exception:
            continue
    return None, {"available": True, "checked": checked, "error": "text_not_found", "patterns": patterns, "area": area}


def find_chat_input_with_uia(hwnd: int, window_rect: Rect) -> tuple[tuple[int, int, str] | None, dict[str, Any]]:
    if not hwnd:
        return None, {"available": False, "error": "foreground_window_not_found"}
    try:
        from pywinauto import Desktop
    except Exception as exc:
        return None, {"available": False, "error": f"pywinauto_unavailable: {exc}"}

    try:
        window = Desktop(backend="uia").window(handle=hwnd)
        descendants = window.descendants()
    except Exception as exc:
        return None, {"available": True, "error": f"uia_descendants_failed: {exc}"}

    candidates: list[tuple[int, int, str, int]] = []
    bottom_top = window_rect.top + int(window_rect.height * 0.55)
    for element in descendants:
        try:
            info = element.element_info
            control_type = normalized_text(getattr(info, "control_type", ""), 40)
            name = normalized_text(element.window_text() or getattr(info, "name", ""), 80)
            rect = element.rectangle()
            left, top, right, bottom = int(rect.left), int(rect.top), int(rect.right), int(rect.bottom)
            if right <= left or bottom <= top:
                continue
            center_x = (left + right) // 2
            center_y = (top + bottom) // 2
            if not (window_rect.left <= center_x <= window_rect.right and bottom_top <= center_y <= window_rect.bottom):
                continue
            score = 0
            if control_type in {"Edit", "Document"}:
                score += 4
            if any(keyword in name for keyword in ["输入", "消息", "回复", "请输入"]):
                score += 3
            if right - left > 220 and bottom - top > 34:
                score += 2
            if score > 0:
                candidates.append((center_x, center_y, f"{control_type}:{name}", score))
        except Exception:
            continue
    candidates.sort(key=lambda item: (-item[3], -item[1]))
    if not candidates:
        return None, {"available": True, "error": "chat_input_not_found"}
    x, y, text, score = candidates[0]
    return (x, y, text), {"available": True, "matchedText": text, "score": score}


def run_job_detail(args: argparse.Namespace) -> None:
    if pyautogui is None:
        emit(
            {
                "ok": False,
                "automation": "pyautogui",
                "missingDependency": True,
                "visualError": f"当前 Python 环境缺少 pyautogui：{PYAUTOGUI_IMPORT_ERROR}",
                "installCommand": "python -m pip install -r crawler/requirements.txt",
            }
        )
        return

    pyautogui.PAUSE = 0.08
    pyautogui.FAILSAFE = True
    set_dpi_awareness()

    draft = args.draft or ""
    debug_dir = Path(args.debug_dir or ".boss-vision-debug")
    trace_id = time.strftime("%Y%m%d_%H%M%S") + f"_{int((time.time() % 1) * 1000):03d}"
    screenshots: list[str] = []
    capture = make_capture(debug_dir, trace_id, screenshots)
    old_clipboard = clipboard_get()

    clicked_continue = False
    draft_filled = False
    continue_match: dict[str, Any] = {}
    input_match: dict[str, Any] = {}

    try:
        time.sleep(max(0.5, float(args.startup_delay_ms) / 1000.0))
        window_activated = activate_boss_window()
        time.sleep(0.35)
        hwnd = get_foreground_hwnd()
        rect = get_foreground_rect()
        capture("01_job_detail_ready")

        point, continue_match = find_clickable_text_with_uia(
            hwnd,
            rect,
            ["继续沟通", "立即沟通", "沟通", "聊一聊"],
            "right",
        )
        if point is not None:
            pyautogui.click(point[0], point[1])
            clicked_continue = True
            time.sleep(max(0.8, float(args.result_wait_ms) / 1000.0))
            capture("02_click_continue")
        else:
            # Fallback: BOSS job detail action buttons are usually near the right-center panel.
            fallback_x = rect.left + int(rect.width * read_float_env("BOSS_DETAIL_CONTINUE_RATIO_X", 0.79))
            fallback_y = rect.top + int(rect.height * read_float_env("BOSS_DETAIL_CONTINUE_RATIO_Y", 0.43))
            pyautogui.click(fallback_x, fallback_y)
            clicked_continue = True
            continue_match = {**continue_match, "fallbackPoint": {"x": fallback_x, "y": fallback_y}}
            time.sleep(max(0.8, float(args.result_wait_ms) / 1000.0))
            capture("02_click_continue_fallback")

        if draft.strip():
            clipboard_set(draft)
            time.sleep(0.25)
            hwnd = get_foreground_hwnd()
            rect = get_foreground_rect()
            input_point, input_match = find_chat_input_with_uia(hwnd, rect)
            if input_point is not None:
                pyautogui.click(input_point[0], input_point[1])
            else:
                fallback_x = rect.left + int(rect.width * read_float_env("BOSS_CHAT_INPUT_RATIO_X", 0.70))
                fallback_y = rect.top + int(rect.height * read_float_env("BOSS_CHAT_INPUT_RATIO_Y", 0.82))
                pyautogui.click(fallback_x, fallback_y)
                input_match = {**input_match, "fallbackPoint": {"x": fallback_x, "y": fallback_y}}
            time.sleep(0.2)
            pyautogui.hotkey("ctrl", "v")
            draft_filled = True
            time.sleep(0.35)
            capture("03_paste_draft")

        emit(
            {
                "ok": True,
                "automation": "pyautogui",
                "mode": "job-detail",
                "windowActivated": window_activated,
                "clickedContinue": clicked_continue,
                "draftFilled": draft_filled,
                "continueMatch": continue_match,
                "inputMatch": input_match,
                "clipboardRestored": old_clipboard is not None or bool(draft),
                "screenshotDir": str(debug_dir),
                "screenshots": screenshots,
            }
        )
    except Exception as exc:
        try:
            capture("error_job_detail")
        finally:
            emit(
                {
                    "ok": False,
                    "automation": "pyautogui",
                    "mode": "job-detail",
                    "clickedContinue": clicked_continue,
                    "draftFilled": draft_filled,
                    "visualError": str(exc),
                    "screenshotDir": str(debug_dir),
                    "screenshots": screenshots,
                }
            )


def run_check() -> None:
    try:
        import pywinauto  # noqa: F401
    except Exception as exc:
        pywinauto_error = str(exc)
        pywinauto_available = False
    else:
        pywinauto_error = ""
        pywinauto_available = True
    emit(
        {
            "ok": PYAUTOGUI_IMPORT_ERROR is None,
            "automation": "pyautogui",
            "pyautoguiAvailable": PYAUTOGUI_IMPORT_ERROR is None,
            "pywinautoAvailable": pywinauto_available,
            "error": str(PYAUTOGUI_IMPORT_ERROR) if PYAUTOGUI_IMPORT_ERROR else "",
            "pywinautoError": pywinauto_error,
            "screen": get_screen_info(),
        }
    )


def run_open_chat(args: argparse.Namespace) -> None:
    if pyautogui is None:
        emit(
            {
                "ok": False,
                "automation": "pyautogui",
                "manualMode": True,
                "devtoolsAvoided": True,
                "missingDependency": True,
                "visualSearched": False,
                "resultClicked": False,
                "visualError": f"当前 Python 环境缺少 pyautogui：{PYAUTOGUI_IMPORT_ERROR}",
                "installCommand": "python -m pip install -r crawler/requirements.txt",
            }
        )
        return

    pyautogui.PAUSE = 0.08
    pyautogui.FAILSAFE = True
    set_dpi_awareness()

    company = normalized_text(args.company, 80)
    contact_name = normalized_text(args.contact_name, 80)
    role = normalized_text(args.role, 80)
    summary = normalized_text(args.summary, 180)
    draft = args.draft or ""
    keyword = build_search_keyword(args.keyword, contact_name, company, role)
    debug_dir = Path(args.debug_dir or ".boss-vision-debug")
    trace_id = time.strftime("%Y%m%d_%H%M%S") + f"_{int((time.time() % 1) * 1000):03d}"
    screenshots: list[str] = []
    capture = make_capture(debug_dir, trace_id, screenshots)
    toast = Toast(company, contact_name, role, summary, keyword, bool(draft))

    old_clipboard = clipboard_get()
    keyword_copied = False
    window_activated = False
    result_clicked = False
    visual_searched = False
    search_point = {"x": -1, "y": -1}
    result_point = {"x": -1, "y": -1}
    matched_result: dict[str, Any] | None = None
    result_recognition: dict[str, Any] = {}

    try:
        toast.pump(max(0.2, float(args.startup_delay_ms) / 1000.0))
        window_activated = activate_boss_window()
        time.sleep(0.25)
        hwnd = get_foreground_hwnd()
        rect = get_foreground_rect()
        fallback_left = int(args.window_left)
        fallback_top = int(args.window_top)
        fallback_width = int(args.window_width)
        fallback_height = int(args.window_height)
        base_left = rect.left if rect.ok else fallback_left
        base_top = rect.top if rect.ok else fallback_top
        width = rect.width if rect.ok and rect.width > 0 else fallback_width
        height = rect.height if rect.ok and rect.height > 0 else fallback_height
        sx, sy = point_from_config(base_left, base_top, width, height, "SEARCH")
        rx, ry = point_from_config(base_left, base_top, width, height, "RESULT")
        search_point = {"x": sx, "y": sy}
        result_point = {"x": rx, "y": ry}
        capture("01_window_activated")

        if args.best_effort_search and keyword:
            clipboard_set(keyword)
            keyword_copied = True
            pyautogui.click(sx, sy)
            time.sleep(0.2)
            capture("02_click_search_box")
            pyautogui.hotkey("ctrl", "a")
            time.sleep(0.08)
            pyautogui.press("backspace")
            time.sleep(0.08)
            pyautogui.hotkey("ctrl", "v")
            time.sleep(0.3)
            capture("03_after_type_keyword")
            pyautogui.press("enter")
            visual_searched = True
            time.sleep(0.45)
            capture("04_press_enter_search")
            toast.pump(max(0.3, float(args.result_wait_ms) / 1000.0))
            capture("05_after_search_results")

            if args.click_first_result:
                match, result_recognition = find_result_with_uia(hwnd, rect, sy, contact_name, company)
                if match is not None:
                    pyautogui.click(match.x, match.y)
                    result_clicked = True
                    result_point = {"x": match.x, "y": match.y}
                    matched_result = {
                        "text": match.text,
                        "method": match.method,
                        "confidence": match.confidence,
                    }
                    time.sleep(0.65)
                    capture("06_click_matched_result")
                elif read_int_env("BOSS_MANUAL_CLICK_FIRST_FALLBACK", 0) == 1:
                    pyautogui.click(rx, ry)
                    result_clicked = True
                    matched_result = {
                        "text": "",
                        "method": "first_result_fallback",
                        "confidence": 0,
                    }
                    time.sleep(0.65)
                    capture("06_click_first_result_fallback")
                else:
                    capture("06_no_matched_result")
        else:
            if not draft and keyword:
                keyword_copied = clipboard_set(keyword)
            capture("02_passive_open_only")

        if old_clipboard is not None:
            clipboard_set(old_clipboard)
        elif draft:
            clipboard_set(draft)

        toast.pump(1.2)
        emit(
            {
                "ok": True,
                "automation": "pyautogui",
                "manualMode": True,
                "devtoolsAvoided": True,
                "systemInput": True,
                "passiveOpenOnly": not visual_searched,
                "visualSearched": visual_searched,
                "resultClicked": result_clicked,
                "searchKeyword": keyword,
                "keywordCopied": keyword_copied,
                "clipboardRestored": old_clipboard is not None or bool(draft),
                "matchedResult": matched_result,
                "resultRecognition": result_recognition,
                "windowActivated": window_activated,
                "windowRect": {
                    "left": rect.left,
                    "top": rect.top,
                    "right": rect.right,
                    "bottom": rect.bottom,
                    "ok": rect.ok,
                },
                "screen": get_screen_info(),
                "screenshotDir": str(debug_dir),
                "screenshots": screenshots,
                "searchPoint": search_point,
                "resultPoint": result_point,
            }
        )
    except Exception as exc:
        try:
            capture("error")
        finally:
            if old_clipboard is not None:
                clipboard_set(old_clipboard)
            elif draft:
                clipboard_set(draft)
            toast.close()
        emit(
            {
                "ok": False,
                "automation": "pyautogui",
                "manualMode": True,
                "devtoolsAvoided": True,
                "systemInput": True,
                "visualSearched": visual_searched,
                "resultClicked": result_clicked,
                "searchKeyword": keyword,
                "clipboardRestored": old_clipboard is not None or bool(draft),
                "matchedResult": matched_result,
                "resultRecognition": result_recognition,
                "visualError": str(exc),
                "screenshotDir": str(debug_dir),
                "screenshots": screenshots,
                "searchPoint": search_point,
                "resultPoint": result_point,
            }
        )
    finally:
        toast.close()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="BOSS visible desktop assistant")
    parser.add_argument("mode", nargs="?", default="open-chat", choices=["check", "open-chat", "job-detail"])
    parser.add_argument("--company", default="")
    parser.add_argument("--contact-name", default="")
    parser.add_argument("--role", default="")
    parser.add_argument("--summary", default="")
    parser.add_argument("--draft", default="")
    parser.add_argument("--keyword", default="")
    parser.add_argument("--best-effort-search", action="store_true")
    parser.add_argument("--click-first-result", action="store_true")
    parser.add_argument("--window-left", type=int, default=80)
    parser.add_argument("--window-top", type=int, default=60)
    parser.add_argument("--window-width", type=int, default=1280)
    parser.add_argument("--window-height", type=int, default=900)
    parser.add_argument("--startup-delay-ms", type=int, default=4500)
    parser.add_argument("--result-wait-ms", type=int, default=1200)
    parser.add_argument("--debug-dir", default=".boss-vision-debug")
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if args.mode == "check":
        run_check()
        return
    if args.mode == "job-detail":
        run_job_detail(args)
        return
    run_open_chat(args)


if __name__ == "__main__":
    main()
