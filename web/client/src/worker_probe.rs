//! Isolated worker/surface proof. Deliberately bypasses the scene renderer and guest runtime.
use ambient_gpu::gpu::Gpu;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct WorkerRenderProbe {
    gpu: Gpu,
    canvas: web_sys::OffscreenCanvas,
    pipeline: wgpu::RenderPipeline,
    uniform: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
}

#[wasm_bindgen]
impl WorkerRenderProbe {
    #[wasm_bindgen(js_name = create)]
    pub async fn create(canvas: web_sys::OffscreenCanvas) -> Result<WorkerRenderProbe, JsValue> {
        let gpu = Gpu::from_offscreen_canvas(canvas.clone())
            .await
            .map_err(|error| JsValue::from_str(&format!("Worker GPU initialization: {error:#}")))?;
        let shader = gpu.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Worker probe triangle"),
            source: wgpu::ShaderSource::Wgsl(r#"
struct State { value: vec4<f32> }
@group(0) @binding(0) var<uniform> state: State;
struct Vertex { @builtin(position) position: vec4<f32>, @location(0) color: vec3<f32> }
@vertex fn vs(@builtin(vertex_index) index: u32) -> Vertex {
    var points = array<vec2<f32>, 3>(vec2<f32>(0.0, 0.20), vec2<f32>(-0.17, -0.15), vec2<f32>(0.17, -0.15));
    if (index >= 3u) {
        var marker: Vertex;
        marker.position = vec4<f32>(points[index - 3u] * 0.18 + vec2<f32>(-0.9 + 0.04*sin(state.value.w*5.0), 0.85), 0.0, 1.0);
        marker.color = vec3<f32>(1.0, 0.65, 0.15);
        return marker;
    }
    let p = points[index];
    let c = cos(state.value.y);
    let s = sin(state.value.y);
    let rotated = vec2<f32>(c*p.x-s*p.y, s*p.x+c*p.y);
    var out: Vertex;
    out.position = vec4<f32>((rotated.x + state.value.x) * state.value.z, rotated.y, 0.0, 1.0);
    out.color = vec3<f32>(0.2 + f32(index)*0.3, 0.85, 1.0);
    return out;
}
@fragment fn fs(in: Vertex) -> @location(0) vec4<f32> { return vec4<f32>(in.color, 1.0); }
"#.into()),
        });
        let uniform = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Worker probe state"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let layout = gpu
            .device
            .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: None,
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let bind_group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        let pipeline_layout = gpu
            .device
            .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: None,
                bind_group_layouts: &[&layout],
                push_constant_ranges: &[],
            });
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("Worker probe"),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: "vs",
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: "fs",
                    targets: &[Some(wgpu::ColorTargetState {
                        format: gpu.swapchain_format(),
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview: None,
            });
        Ok(Self {
            gpu,
            canvas,
            pipeline,
            uniform,
            bind_group,
        })
    }

    pub fn resize(&self, width: u32, height: u32) {
        self.canvas.set_width(width.max(1));
        self.canvas.set_height(height.max(1));
        let surface = self.gpu.surface.as_ref().unwrap();
        surface.configure(
            &self.gpu.device,
            &self.gpu.sc_desc(glam::uvec2(width.max(1), height.max(1))),
        );
    }

    /// Returns false for a recoverable surface interruption; fatal failures reach the UI.
    pub fn frame(&self, x: f32, angle: f32, time: f32, visible: bool) -> Result<bool, JsValue> {
        let surface = self.gpu.surface.as_ref().unwrap();
        let frame = match surface.get_current_texture() {
            Ok(frame) => frame,
            Err(wgpu::SurfaceError::Lost | wgpu::SurfaceError::Outdated) => {
                self.resize(self.canvas.width(), self.canvas.height());
                return Ok(false);
            }
            Err(wgpu::SurfaceError::Timeout) => return Ok(false),
            Err(error) => return Err(JsValue::from_str(&format!("Worker surface: {error}"))),
        };
        let values = [
            if visible { x } else { 10.0 },
            angle,
            self.canvas.height() as f32 / self.canvas.width() as f32,
            time,
        ];
        let bytes: Vec<u8> = values
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect();
        self.gpu.queue.write_buffer(&self.uniform, 0, &bytes);
        let view = frame.texture.create_view(&Default::default());
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: 0.015,
                            g: 0.025,
                            b: 0.045,
                            a: 1.0,
                        }),
                        store: true,
                    },
                })],
                depth_stencil_attachment: None,
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &self.bind_group, &[]);
            pass.draw(0..6, 0..1);
        }
        self.gpu.queue.submit(Some(encoder.finish()));
        frame.present();
        Ok(true)
    }
}
