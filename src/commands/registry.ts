import { CommandDispatcher } from './index';

// Admin
import { recoverCommand } from './admin/recover';

// Campaigns
import { selectCampaignCommand } from './campaigns/select';

// Config
import { setCmdChannelCommand, setSummaryChannelCommand, setEmailCommand } from './config/set';
import { languageCommand } from './config/language';

// Help
import { helpCommand } from './help/help';

// Meta
import { forgetMeCommand } from './meta/forgetMe';
import { myDataCommand } from './meta/myData';

// Locations
import { locationCommand } from './locations/location';

// Narrative
// Sessions
import { cronacaCommand } from './sessions/cronaca';
import { downloadCommand } from './sessions/download';
import { listenCommand } from './sessions/listen';
import { pauseCommand } from './sessions/pause';
import { stopCommand } from './sessions/stop';

// Timeline
import { dateCommand } from './timeline/date';

export function registerAllCommands(dispatcher: CommandDispatcher) {
    // Admin
    dispatcher.register(recoverCommand);

    // Campaigns
    dispatcher.register(selectCampaignCommand);

    // Config
    dispatcher.register(setCmdChannelCommand);
    dispatcher.register(setSummaryChannelCommand);
    dispatcher.register(setEmailCommand);
    dispatcher.register(languageCommand);

    // Help
    dispatcher.register(helpCommand);

    // Meta
    dispatcher.register(forgetMeCommand);
    dispatcher.register(myDataCommand);

    // Locations
    dispatcher.register(locationCommand);

    // Sessions
    dispatcher.register(cronacaCommand);
    dispatcher.register(downloadCommand);
    dispatcher.register(listenCommand);
    dispatcher.register(pauseCommand);
    dispatcher.register(stopCommand);

    // Timeline
    dispatcher.register(dateCommand);
}
