// Registers the first-party macros. The editor imports `macroFold` from here, so this runs before
// any editor mounts.
import { registerExtension, registerMacro } from "./registry";
import "./disabled-macro"; // installs the placeholder for a switched-off extension's macros
import { BUNDLED_WEB_EXTENSIONS } from "../../extensions/bundled";
import { plantumlMacro } from "./plantuml";
import { calloutMacros } from "./callout";
import { excalidrawMacro } from "./excalidraw";
import { tableMacro } from "./table";
import { columnsMacro, tabsMacro, detailsMacro } from "./layout-directives";
import { transcludeMacro } from "./transclude";
import { embedMacro } from "./embed";
import { taggedMacro } from "./tagged";
import { childrenMacro } from "./children";
import { todoMacro } from "./todo";

// Bundled extensions register through their manifests.
BUNDLED_WEB_EXTENSIONS.forEach(registerExtension);
registerMacro(plantumlMacro); // source until a render service is configured
calloutMacros.forEach(registerMacro); // note / info / tip / warning / danger
registerMacro(excalidrawMacro);
registerMacro(tableMacro);
registerMacro(columnsMacro);
registerMacro(tabsMacro);
registerMacro(detailsMacro);
registerMacro(transcludeMacro); // host-mediated
registerMacro(embedMacro); // host-mediated sandboxed iframe
registerMacro(taggedMacro); // member-only
registerMacro(childrenMacro); // member-only
registerMacro(todoMacro); // task list with progress ring

export { macroFold } from "./fold";
export { findFenceMacro, findDirectiveMacro, registeredFenceLangs, registeredDirectiveNames, registeredMacros, setDisabledExtensions } from "./registry";
export type { Macro, FenceMacro, DirectiveMacro, MacroContext, MacroTheme, WebExtension } from "./registry";
