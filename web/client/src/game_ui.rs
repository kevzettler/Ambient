//! UI resources are lifecycle data; changing numeric UI values remain in SAB.
use ambient_ecs::{Component, EntityId, World};
use ambient_native_std::{
    asset_cache::{AssetCache, SyncAssetKeyExt},
    asset_url::{AssetUrl, ContentBaseUrlKey},
};
use std::str::FromStr;

pub fn string(world: &World, id: EntityId, c: Component<String>) -> Option<&str> {
    if world.has_component(id, c) {
        Some(world.get_ref(id, c).unwrap().as_str())
    } else {
        None
    }
}
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiDescriptor {
    pub ui_scene: bool,
    pub text: Option<String>,
    pub background_url: Option<String>,
    pub font_family: Option<String>,
    pub double_sided: Option<bool>,
    #[serde(skip)]
    raw_background_url: Option<String>,
}
impl UiDescriptor {
    pub fn matches(&self, world: &World, id: EntityId) -> bool {
        self.ui_scene == world.has_component(id, ambient_core::ui_scene())
            && self.text.as_deref() == string(world, id, ambient_ui_native::text())
            && self.raw_background_url.as_deref()
                == string(world, id, ambient_ui_native::rect::background_url())
            && self.font_family.as_deref() == string(world, id, ambient_ui_native::font_family())
            && self.double_sided
                == if world.has_component(id, ambient_renderer::double_sided()) {
                    Some(world.get(id, ambient_renderer::double_sided()).unwrap())
                } else {
                    None
                }
    }
    pub fn capture(world: &World, id: EntityId, assets: &AssetCache) -> anyhow::Result<Self> {
        let raw = string(world, id, ambient_ui_native::rect::background_url());
        let background_url = raw
            .map(|raw| -> anyhow::Result<String> {
                Ok(AssetUrl::from_str(raw)?
                    .resolve(&ContentBaseUrlKey.get(assets))?
                    .to_download_url(assets)?
                    .to_string())
            })
            .transpose()?;
        Ok(Self {
            ui_scene: world.has_component(id, ambient_core::ui_scene()),
            text: string(world, id, ambient_ui_native::text()).map(str::to_owned),
            background_url,
            raw_background_url: raw.map(str::to_owned),
            font_family: string(world, id, ambient_ui_native::font_family()).map(str::to_owned),
            double_sided: if world.has_component(id, ambient_renderer::double_sided()) {
                Some(world.get(id, ambient_renderer::double_sided()).unwrap())
            } else {
                None
            },
        })
    }
}
