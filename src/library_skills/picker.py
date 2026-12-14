from typing import cast

from rich.console import Console
from rich.text import Text
from rich_toolkit.menu import Menu, Option
from rich_toolkit.styles import MinimalStyle

from .includes import PackageTree
from .scanner import Skill
from .ui import RICH_THEME


class SkillMenuStyle(MinimalStyle):
    """Render headings around the menu's selectable skills, including filtered results."""

    def __init__(self, tree: PackageTree, console: Console):
        super().__init__(theme=RICH_THEME)
        self.tree = tree
        self.console = console

    def _build_menu_options(self, element: Menu[Skill], separator: Text) -> Text:
        options = element.options
        if not options:
            return super()._build_menu_options(element, separator)
        by_skill = {option["value"]: option for option in options}
        current = options[element.selected]["value"]
        lines: list[Text] = []
        cursor = 0
        for depth, label, skill in self.tree.rows(by_skill):
            line = Text("  " * depth)
            if skill is None:
                line.append(label, style="bold")
            else:
                if skill == current:
                    cursor = len(lines)
                checked = element.is_option_checked_by_ref(by_skill[skill])
                prefix = element.active_prefix if checked else element.inactive_prefix
                line.append(
                    f"{prefix} {label}",
                    style="selected" if skill == current else "text",
                )
            lines.append(line)

        # Headings take up terminal rows but never take keyboard focus.
        height = element.get_max_visible(self.console) or len(lines)
        start = max(0, min(cursor - height // 2, len(lines) - height))
        return separator.join(lines[start : start + height])


def select_skills(
    skills: list[Skill], tree: PackageTree, console: Console
) -> list[Skill]:
    options = [
        Option({"name": f"{skill.name} ({skill.package_name})", "value": skill})
        for _, _, skill in tree.rows(skills)
        if skill is not None
    ]
    menu = Menu(
        "Select skills to install (press Space to select, Enter to confirm):",
        options=options,
        style=SkillMenuStyle(tree, console),
        multiple=True,
        allow_filtering=True,
    )
    return cast(list[Skill], menu.ask())
