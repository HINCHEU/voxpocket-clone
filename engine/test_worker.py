"""Script-splitting checks. Run: python engine/test_worker.py (with the engine venv's python)."""
import worker

KH = "សួស្តីបង។"
assert worker.split_script(f"(happy, smiling tone){KH}") == [f"(happy, smiling tone){KH}"]
assert worker.split_script(f"(sad)\n{KH}") == [f"(sad, low and slow tone){KH}"]              # tag alone on its line
assert worker.split_script(f"(sad)\n\n  {KH}\n{KH}") == [f"(sad, low and slow tone){KH}", KH]  # only the next text line
assert worker.split_script(f"(sad)\n(happy){KH}") == [f"(happy, smiling tone){KH}"]         # the line's own tag wins
assert worker.split_script(f"{KH}\n(sad)") == [KH]                                          # trailing tag: nothing to apply to
assert worker.split_script(f"{KH} (happy) {KH}") == [KH, f"(happy, smiling tone){KH}"]       # mid-line tag
assert worker.split_script(f"(sad){KH} (Happy){KH}") == [f"(sad, low and slow tone){KH}", f"(happy, smiling tone){KH}"]
assert worker.split_script("Use Tauri (such as Vue.js, React) today.") == ["Use Tauri (such as Vue.js, React) today."]  # plain brackets
assert worker.split_script(f"(A young woman, clear voice){KH}") == [f"(A young woman, clear voice){KH}"]  # voice description
print("ok")
