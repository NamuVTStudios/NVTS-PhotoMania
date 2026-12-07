import { initializePreferences } from '../panels/PreferencesPanel';
import { getLocaleController, observeLocalizedDOM } from '@nvts/shared-ui';
import { HomeScreenController } from '../screens/HomeScreenController';

export type LaunchProject = (
    root: HTMLElement,
    wasmBaseUrl: string,
    name: string,
    width: number,
    height: number,
    file?: File,
) => Promise<void>;

/** Coordina el arranque de PhotoMania y la transición desde la pantalla de inicio al editor. */
export class AppManager {
    private stopLocalization: (() => void) | null = null;
    private homeScreen: HomeScreenController | null = null;

    async start(root: HTMLElement, wasmBaseUrl: string, launchProject: LaunchProject, initialFile?: File): Promise<void> {
        const preferences = await initializePreferences();
        const localeController = getLocaleController();
        localeController.setLocale(preferences.locale);
        this.stopLocalization?.();
        this.stopLocalization = observeLocalizedDOM(root, { controller: localeController, namespace: 'photomania' });
        this.homeScreen = new HomeScreenController(root, (name, width, height, file) =>
            launchProject(root, wasmBaseUrl, name, width, height, file),
        );
        this.homeScreen.mount();
        if (initialFile) await this.homeScreen.openStartupFile(initialFile);
    }
}
