
package com.nemo.app;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(NemoGalleryPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
